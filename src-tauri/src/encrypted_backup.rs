//! Authenticated encrypted backup container (`TMBK1`) for cross-device and
//! clean-install recovery on Android and Desktop (Notion §5, §6).
//!
//! Format (`header = 38 bytes`, authenticated via AES-256-GCM AAD):
//! - `0..5`: magic `b"TMBK1"`
//! - `5..6`: format version (`1u8`)
//! - `6..10`: PBKDF2-HMAC-SHA256 iteration count (`u32` big-endian)
//! - `10..26`: random 16-byte salt
//! - `26..38`: random 12-byte AES-GCM nonce
//! - `38..`: AES-256-GCM ciphertext + 16-byte authentication tag over gzipped SQLite bytes

use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Key, Nonce,
};
use flate2::{read::GzDecoder, write::GzEncoder, Compression};
use pbkdf2::pbkdf2_hmac;
use sha2::Sha256;
use std::io::{Read, Write};
use zeroize::Zeroizing;

pub const BACKUP_MAGIC: &[u8; 5] = b"TMBK1";
pub const BACKUP_FORMAT_VERSION: u8 = 1;
pub const PBKDF2_ITERATIONS: u32 = 200_000;
const MIN_ITERATIONS: u32 = 10_000;
const MAX_ITERATIONS: u32 = 2_000_000;
const SALT_LEN: usize = 16;
const NONCE_LEN: usize = 12;
const HEADER_LEN: usize = 5 + 1 + 4 + SALT_LEN + NONCE_LEN;
const MIN_PASSPHRASE_CHARS: usize = 8;
pub const SQLITE_HEADER_MAGIC: &[u8; 16] = b"SQLite format 3\0";
pub const MAX_BACKUP_CIPHER_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_SQLITE_RAW_BYTES: u64 = 128 * 1024 * 1024;

/// Return `true` when `bytes` begins with the `TMBK1` encrypted backup magic header.
pub fn is_encrypted_backup(bytes: &[u8]) -> bool {
    bytes.starts_with(BACKUP_MAGIC)
}

/// Validate a user passphrase before sealing a new encrypted backup.
pub fn validate_passphrase_for_creation(passphrase: &str) -> Result<(), String> {
    if passphrase.trim().is_empty() || passphrase.chars().count() < MIN_PASSPHRASE_CHARS {
        return Err(format!(
            "Podaj hasło kopii (co najmniej {MIN_PASSPHRASE_CHARS} znaków)."
        ));
    }
    Ok(())
}

fn derive_key(passphrase: &str, salt: &[u8], iterations: u32) -> Zeroizing<[u8; 32]> {
    let mut key = Zeroizing::new([0u8; 32]);
    pbkdf2_hmac::<Sha256>(passphrase.as_bytes(), salt, iterations, key.as_mut());
    key
}

/// Compress, authenticate, and encrypt validated raw SQLite bytes using `passphrase`.
pub fn seal_sqlite_bytes(raw_sqlite: &[u8], passphrase: &str) -> Result<Vec<u8>, String> {
    validate_passphrase_for_creation(passphrase)?;
    if !raw_sqlite.starts_with(SQLITE_HEADER_MAGIC) {
        return Err("Nieprawidłowy obraz bazy danych do zaszyfrowania.".into());
    }
    if (raw_sqlite.len() as u64) > MAX_SQLITE_RAW_BYTES {
        return Err("Baza danych przekracza dopuszczalny rozmiar kopii.".into());
    }

    let mut compressed = Vec::new();
    {
        let mut encoder = GzEncoder::new(&mut compressed, Compression::default());
        encoder
            .write_all(raw_sqlite)
            .map_err(|_| "Nie udało się skompresować kopii zapasowej.".to_string())?;
        encoder
            .finish()
            .map_err(|_| "Nie udało się ukończyć kompresji kopii.".to_string())?;
    }

    let mut salt = [0u8; SALT_LEN];
    let mut nonce_bytes = [0u8; NONCE_LEN];
    getrandom::fill(&mut salt)
        .map_err(|_| "Brak bezpiecznego generatora liczb losowych.".to_string())?;
    getrandom::fill(&mut nonce_bytes)
        .map_err(|_| "Brak bezpiecznego generatora liczb losowych.".to_string())?;

    let mut header = [0u8; HEADER_LEN];
    header[0..5].copy_from_slice(BACKUP_MAGIC);
    header[5] = BACKUP_FORMAT_VERSION;
    header[6..10].copy_from_slice(&PBKDF2_ITERATIONS.to_be_bytes());
    header[10..10 + SALT_LEN].copy_from_slice(&salt);
    header[10 + SALT_LEN..HEADER_LEN].copy_from_slice(&nonce_bytes);

    let key_bytes = derive_key(passphrase, &salt, PBKDF2_ITERATIONS);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key_bytes.as_slice()));
    let nonce = Nonce::from_slice(&nonce_bytes);
    let ciphertext = cipher
        .encrypt(
            nonce,
            Payload {
                msg: compressed.as_slice(),
                aad: &header,
            },
        )
        .map_err(|_| "Nie udało się zaszyfrować kopii zapasowej.".to_string())?;

    let mut out = Vec::with_capacity(HEADER_LEN + ciphertext.len());
    out.extend_from_slice(&header);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

/// Authenticate, decrypt, and decompress an encrypted `TMBK1` backup container.
pub fn open_sqlite_bytes(blob: &[u8], passphrase: &str) -> Result<Vec<u8>, String> {
    if blob.len() > MAX_BACKUP_CIPHER_BYTES {
        return Err("Plik kopii jest zbyt duży do bezpiecznego odczytu.".into());
    }
    if !is_encrypted_backup(blob) || blob.len() <= HEADER_LEN + 16 {
        return Err("Uszkodzony lub nieobsługiwany plik zaszyfrowanej kopii.".into());
    }
    if passphrase.is_empty() {
        return Err("Ta kopia jest zaszyfrowana. Podaj hasło kopii.".into());
    }

    let version = blob[5];
    if version != BACKUP_FORMAT_VERSION {
        return Err("Nieobsługiwana wersja formatu zaszyfrowanej kopii.".into());
    }
    let iterations = u32::from_be_bytes([blob[6], blob[7], blob[8], blob[9]]);
    if !(MIN_ITERATIONS..=MAX_ITERATIONS).contains(&iterations) {
        return Err("Nieprawidłowy nagłówek zaszyfrowanej kopii.".into());
    }

    let header = &blob[0..HEADER_LEN];
    let salt = &blob[10..10 + SALT_LEN];
    let nonce_bytes = &blob[10 + SALT_LEN..HEADER_LEN];
    let ciphertext = &blob[HEADER_LEN..];

    let key_bytes = derive_key(passphrase, salt, iterations);
    let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(key_bytes.as_slice()));
    let nonce = Nonce::from_slice(nonce_bytes);
    let compressed = cipher
        .decrypt(
            nonce,
            Payload {
                msg: ciphertext,
                aad: header,
            },
        )
        .map_err(|_| "Nieprawidłowe hasło kopii lub uszkodzony plik kopii.".to_string())?;

    let decoder = GzDecoder::new(compressed.as_slice());
    let mut limited = decoder.take(MAX_SQLITE_RAW_BYTES + 1);
    let mut raw = Vec::new();
    limited
        .read_to_end(&mut raw)
        .map_err(|_| "Nieprawidłowe hasło kopii lub uszkodzony plik kopii.".to_string())?;
    if (raw.len() as u64) > MAX_SQLITE_RAW_BYTES || !raw.starts_with(SQLITE_HEADER_MAGIC) {
        return Err("Kopia po odszyfrowaniu nie zawiera prawidłowej bazy SQLite.".into());
    }
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fake_sqlite_bytes() -> Vec<u8> {
        let mut raw = Vec::from(SQLITE_HEADER_MAGIC.as_slice());
        raw.extend_from_slice(&[0x12, 0x34, 0x56, 0x78].repeat(1024));
        raw
    }

    #[test]
    fn round_trip_encrypt_and_decrypt_preserves_sqlite_bytes() {
        let raw = fake_sqlite_bytes();
        let sealed = seal_sqlite_bytes(&raw, "BezpieczneHaslo2026!").expect("seal");
        assert!(is_encrypted_backup(&sealed));
        assert_ne!(&sealed[HEADER_LEN..], &raw[..]);
        let opened = open_sqlite_bytes(&sealed, "BezpieczneHaslo2026!").expect("open");
        assert_eq!(opened, raw);
    }

    #[test]
    fn wrong_passphrase_and_empty_passphrase_are_rejected() {
        let raw = fake_sqlite_bytes();
        let sealed = seal_sqlite_bytes(&raw, "TajneHaslo123").expect("seal");
        assert_eq!(
            open_sqlite_bytes(&sealed, "").unwrap_err(),
            "Ta kopia jest zaszyfrowana. Podaj hasło kopii."
        );
        assert_eq!(
            open_sqlite_bytes(&sealed, "ZleHaslo123").unwrap_err(),
            "Nieprawidłowe hasło kopii lub uszkodzony plik kopii."
        );
    }

    #[test]
    fn short_or_whitespace_passphrase_is_rejected_on_creation() {
        let raw = fake_sqlite_bytes();
        assert!(seal_sqlite_bytes(&raw, "1234567").is_err());
        assert!(seal_sqlite_bytes(&raw, "        ").is_err());
        assert!(seal_sqlite_bytes(b"not-sqlite", "BezpieczneHaslo").is_err());
    }

    #[test]
    fn tampered_header_ciphertext_or_truncated_blob_fails_tag_check() {
        let raw = fake_sqlite_bytes();
        let sealed = seal_sqlite_bytes(&raw, "BezpieczneHaslo").expect("seal");

        let mut bad_salt = sealed.clone();
        bad_salt[12] ^= 0x01;
        assert!(open_sqlite_bytes(&bad_salt, "BezpieczneHaslo").is_err());

        let mut bad_body = sealed.clone();
        let last = bad_body.len() - 1;
        bad_body[last] ^= 0x80;
        assert!(open_sqlite_bytes(&bad_body, "BezpieczneHaslo").is_err());

        assert!(open_sqlite_bytes(&sealed[..HEADER_LEN], "BezpieczneHaslo").is_err());
    }

    #[test]
    fn forged_extreme_iteration_count_is_rejected() {
        let raw = fake_sqlite_bytes();
        let mut sealed = seal_sqlite_bytes(&raw, "BezpieczneHaslo").expect("seal");
        sealed[6..10].copy_from_slice(&u32::MAX.to_be_bytes());
        assert!(open_sqlite_bytes(&sealed, "BezpieczneHaslo").is_err());
    }
}
