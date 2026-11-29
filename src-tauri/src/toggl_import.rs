//! DEV-40 PR A: pure parser for a Toggl Track "Detailed" CSV export.
//!
//! Specification: `docs/TECH-13-TOGGL-CSV-IMPORT.md` (§1.3 file rules, §3 time,
//! §4.1 keys, §8.1 expected results; decisions O2–O10 approved 25.11.2026).
//!
//! The module has no SQLite access and no I/O. It turns the bytes of a file,
//! the IANA time zone chosen by the user and the current instant into a plan:
//! one status per data record, both idempotency keys and the file hash.
//! Database checks (zone of earlier batches, mapping to existing objects,
//! overlap with stored entries) belong to PR C.
//!
//! Fail closed: anything the parser cannot interpret unambiguously rejects
//! the whole file or the row. Nothing is guessed, truncated or repaired.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::OnceLock;

use jiff::civil::DateTime;
use jiff::tz::{AmbiguousOffset, TimeZone, TimeZoneDatabase};
use sha2::{Digest, Sha256};

/// O5: the whole file. 10 MiB; the UI checks `File.size` against the same value.
pub const MAX_FILE_BYTES: usize = 10 * 1024 * 1024;
/// O5: data records, without the header.
pub const MAX_DATA_ROWS: usize = 50_000;
/// §1.3: one record, without its terminator.
pub const MAX_RECORD_BYTES: usize = 64 * 1024;
/// §6: columns in the header.
pub const MAX_COLUMNS: usize = 64;
/// `valid_name` in `main.rs`.
pub const MAX_NAME_CHARS: usize = 200;
/// `valid_description` in `main.rs`.
pub const MAX_DESCRIPTION_CHARS: usize = 2000;
/// Toggl entry IDs are decimal numbers (assumption until O1); u64 has 20 digits.
pub const MAX_TOGGL_ID_DIGITS: usize = 20;
/// Hours in `Duration`; more than 999 999 h is not a time entry.
const MAX_DURATION_HOUR_DIGITS: usize = 6;
/// Earliest accepted year; earlier dates cannot come from Toggl.
const MIN_YEAR: i16 = 1970;
/// Version prefix of the local fingerprint (§4.1, version 3).
pub const LOCAL_KEY_VERSION: &str = "toggl-csv/v3";
const KEY_SEPARATOR: char = '\u{1F}';

/// Columns the parser understands. Everything else is ignored and listed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Column {
    TogglId,
    User,
    Email,
    Client,
    Project,
    Task,
    Description,
    Billable,
    StartDate,
    StartTime,
    EndDate,
    EndTime,
    Duration,
    Tags,
}

impl Column {
    /// Canonical header name, used in messages.
    pub fn name(self) -> &'static str {
        match self {
            Column::TogglId => "ID",
            Column::User => "User",
            Column::Email => "Email",
            Column::Client => "Client",
            Column::Project => "Project",
            Column::Task => "Task",
            Column::Description => "Description",
            Column::Billable => "Billable",
            Column::StartDate => "Start date",
            Column::StartTime => "Start time",
            Column::EndDate => "End date",
            Column::EndTime => "End time",
            Column::Duration => "Duration",
            Column::Tags => "Tags",
        }
    }
}

/// Closed alias list (§1.3). Matching is exact after trimming spaces; the list
/// is closed again after the real header arrives (O1).
const HEADER_ALIASES: &[(&str, Column)] = &[
    ("ID", Column::TogglId),
    ("User", Column::User),
    ("Email", Column::Email),
    ("Client", Column::Client),
    ("Project", Column::Project),
    ("Task", Column::Task),
    ("Description", Column::Description),
    ("Billable", Column::Billable),
    ("Start date", Column::StartDate),
    ("Start time", Column::StartTime),
    ("End date", Column::EndDate),
    ("Stop date", Column::EndDate),
    ("End time", Column::EndTime),
    ("Stop time", Column::EndTime),
    ("Duration", Column::Duration),
    ("Tags", Column::Tags),
];

const REQUIRED_COLUMNS: &[Column] = &[
    Column::Client,
    Column::Project,
    Column::Description,
    Column::StartDate,
    Column::StartTime,
    Column::EndDate,
    Column::EndTime,
    Column::Duration,
];

/// Reasons for refusing the whole file. Nothing from such a file is imported.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileRejection {
    TooLarge { bytes: usize },
    UnsupportedEncodingBom,
    NulByte,
    NotUtf8,
    Empty,
    UnknownTimeZone,
    UnclosedQuote { line: usize },
    StrayQuote { line: usize },
    TextAfterClosingQuote { line: usize },
    BareCarriageReturn { line: usize },
    RecordTooLong { line: usize },
    TooManyColumns { found: usize },
    FieldCountMismatch { line: usize, expected: usize, found: usize },
    TooManyRows { found: usize },
    EmptyColumnName { position: usize },
    DuplicateColumn { name: String },
    MissingColumn { column: Column },
    MultiplePeople { column: Column },
    /// The strict scanner and the `csv` crate disagree; refuse rather than pick one.
    InconsistentStructure,
}

impl FileRejection {
    /// Stable code for UI filtering and tests.
    pub fn code(&self) -> &'static str {
        match self {
            FileRejection::TooLarge { .. } => "file_too_large",
            FileRejection::UnsupportedEncodingBom => "file_utf16_or_utf32",
            FileRejection::NulByte => "file_nul_byte",
            FileRejection::NotUtf8 => "file_not_utf8",
            FileRejection::Empty => "file_empty",
            FileRejection::UnknownTimeZone => "unknown_time_zone",
            FileRejection::UnclosedQuote { .. } => "csv_unclosed_quote",
            FileRejection::StrayQuote { .. } => "csv_stray_quote",
            FileRejection::TextAfterClosingQuote { .. } => "csv_text_after_quote",
            FileRejection::BareCarriageReturn { .. } => "csv_bare_cr",
            FileRejection::RecordTooLong { .. } => "csv_record_too_long",
            FileRejection::TooManyColumns { .. } => "csv_too_many_columns",
            FileRejection::FieldCountMismatch { .. } => "csv_field_count",
            FileRejection::TooManyRows { .. } => "file_too_many_rows",
            FileRejection::EmptyColumnName { .. } => "header_empty_name",
            FileRejection::DuplicateColumn { .. } => "header_duplicate",
            FileRejection::MissingColumn { .. } => "header_missing",
            FileRejection::MultiplePeople { .. } => "multiple_people",
            FileRejection::InconsistentStructure => "csv_inconsistent",
        }
    }

    /// User-facing message (§7).
    pub fn message(&self) -> String {
        match self {
            FileRejection::TooLarge { .. } => "Plik przekracza 10 MB.".into(),
            FileRejection::UnsupportedEncodingBom | FileRejection::NotUtf8 | FileRejection::NulByte => {
                "Plik nie jest w UTF-8. Zapisz plik jako UTF-8 albo użyj oryginalnego pliku z Toggl.".into()
            }
            FileRejection::Empty => "Plik jest pusty.".into(),
            FileRejection::UnknownTimeZone => "Nieznana strefa czasowa.".into(),
            FileRejection::UnclosedQuote { line } => format!("Uszkodzony plik CSV: niedomknięty cudzysłów (linia {line})."),
            FileRejection::StrayQuote { line } | FileRejection::TextAfterClosingQuote { line } => {
                format!("Uszkodzony plik CSV: niepoprawny cudzysłów (linia {line}).")
            }
            FileRejection::BareCarriageReturn { line } => format!("Uszkodzony plik CSV: niepoprawny koniec linii (linia {line})."),
            FileRejection::RecordTooLong { line } => format!("Uszkodzony plik CSV: rekord dłuższy niż 64 KiB (linia {line})."),
            FileRejection::TooManyColumns { found } => format!("Nieznany układ kolumn: {found} kolumn, najwyżej {MAX_COLUMNS}."),
            FileRejection::FieldCountMismatch { line, expected, found } => {
                format!("Uszkodzony plik CSV: linia {line} ma {found} pól zamiast {expected}.")
            }
            FileRejection::TooManyRows { found } => format!("Plik ma {found} wierszy, najwyżej {MAX_DATA_ROWS}."),
            FileRejection::EmptyColumnName { position } => format!("Nieznany układ kolumn: pusta nazwa kolumny {position}."),
            FileRejection::DuplicateColumn { name } => format!("Nieznany układ kolumn: powtórzona kolumna {name}."),
            FileRejection::MissingColumn { column } => {
                format!("Nieznany układ kolumn: brak {}. Użyj oryginalnego pliku z Toggl.", column.name())
            }
            FileRejection::MultiplePeople { .. } => "Plik zawiera wpisy wielu osób.".into(),
            FileRejection::InconsistentStructure => "Uszkodzony plik CSV: niejednoznaczna struktura.".into(),
        }
    }
}

/// Reasons for rejecting one row. Every row gets exactly one status (§3.7).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RowRejection {
    InvalidTogglId,
    MissingEnd,
    InvalidDateTime,
    NegativeDuration,
    InvalidDuration,
    InvalidName { column: Column },
    InvalidDescription,
    InvalidBillable,
    ZeroDuration,
    NonexistentLocalTime,
    AmbiguousLocalTime,
    DurationMismatch,
    EndInFuture,
    MissingProject,
    MissingClient,
    /// R10: another row of the file has the same local key or Toggl ID.
    DuplicateInFile { other_row: usize },
    /// D10 within the file: the row overlaps another accepted row.
    OverlapInFile { other_row: usize },
}

impl RowRejection {
    pub fn code(&self) -> &'static str {
        match self {
            RowRejection::InvalidTogglId => "invalid_toggl_id",
            RowRejection::MissingEnd => "missing_end",
            RowRejection::InvalidDateTime => "invalid_date_time",
            RowRejection::NegativeDuration => "negative_duration",
            RowRejection::InvalidDuration => "invalid_duration",
            RowRejection::InvalidName { .. } => "invalid_name",
            RowRejection::InvalidDescription => "invalid_description",
            RowRejection::InvalidBillable => "invalid_billable",
            RowRejection::ZeroDuration => "zero_duration",
            RowRejection::NonexistentLocalTime => "nonexistent_local_time",
            RowRejection::AmbiguousLocalTime => "ambiguous_local_time",
            RowRejection::DurationMismatch => "duration_mismatch",
            RowRejection::EndInFuture => "end_in_future",
            RowRejection::MissingProject => "missing_project",
            RowRejection::MissingClient => "missing_client",
            RowRejection::DuplicateInFile { .. } => "duplicate_in_file",
            RowRejection::OverlapInFile { .. } => "overlap_in_file",
        }
    }

    /// User-facing message (§7). `zone` is the chosen IANA zone.
    pub fn message(&self, zone: &str) -> String {
        match self {
            RowRejection::InvalidTogglId => "Nieprawidłowe ID wpisu Toggl".into(),
            RowRejection::MissingEnd => "Pomiar bez zakończenia".into(),
            RowRejection::InvalidDateTime => "Nieprawidłowa data lub godzina (wymagane RRRR-MM-DD i GG:MM:SS)".into(),
            RowRejection::NegativeDuration => "Czas ujemny".into(),
            RowRejection::InvalidDuration => "Nieprawidłowy czas trwania (wymagane G:MM:SS)".into(),
            RowRejection::InvalidName { column } => {
                format!("Nieprawidłowa nazwa w kolumnie {} (1–200 znaków, bez znaków sterujących)", column.name())
            }
            RowRejection::InvalidDescription => "Opis dłuższy niż 2000 znaków albo z niedozwolonymi znakami".into(),
            RowRejection::InvalidBillable => "Nieznana wartość Billable".into(),
            RowRejection::ZeroDuration => "Czas zerowy".into(),
            RowRejection::NonexistentLocalTime => format!("Godzina nie istnieje w strefie {zone} (zmiana czasu)"),
            RowRejection::AmbiguousLocalTime => "Niejednoznaczna godzina przy zmianie czasu".into(),
            RowRejection::DurationMismatch => "Niezgodny czas trwania".into(),
            RowRejection::EndInFuture => "Koniec wpisu w przyszłości".into(),
            RowRejection::MissingProject => "Brak projektu — wpis do wyjaśnienia".into(),
            RowRejection::MissingClient => "Brak klienta".into(),
            RowRejection::DuplicateInFile { .. } => "Powtórzony wiersz w pliku".into(),
            RowRejection::OverlapInFile { other_row } => format!("Nakłada się na inny wiersz pliku (wiersz {other_row})"),
        }
    }
}

/// A row that passed every parser stage. Names are trimmed, not yet mapped.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidEntry {
    pub client: String,
    pub project: String,
    pub task: Option<String>,
    /// Trimmed, CRLF normalised to LF. Stored as is (formula protection is applied on export).
    pub description: String,
    /// `None` when the file has no `Billable` column (O13 is open: the caller decides).
    pub billable: Option<bool>,
    /// Raw `Tags` cell (O4), empty when the column or the value is missing.
    pub tags_raw: String,
    pub start_unix: i64,
    pub end_unix: i64,
    pub duration_seconds: i64,
    /// Local wall-clock values from the file, `YYYY-MM-DD HH:MM:SS`, for the preview.
    pub local_start: String,
    pub local_end: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RowOutcome {
    Valid(ValidEntry),
    Rejected(RowRejection),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedRow {
    /// 1-based data record number (`imported_entries.source_row`).
    pub source_row: usize,
    /// 1-based line of the file where the record starts.
    pub source_line: usize,
    /// §4.1 fingerprint; `None` when the row failed format validation.
    pub local_key: Option<String>,
    /// §4.1 second key; `None` without an `ID` column or with an empty value.
    pub toggl_id: Option<String>,
    pub outcome: RowOutcome,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ParsedFile {
    /// SHA-256 of the bytes as received, BOM included, lowercase hex.
    pub file_sha256: String,
    /// Canonical IANA name of the chosen zone.
    pub time_zone: String,
    /// `false` = O13 situation; the parser only reports it.
    pub has_billable_column: bool,
    pub has_toggl_id_column: bool,
    /// Header names outside the alias list, in file order.
    pub ignored_columns: Vec<String>,
    pub rows: Vec<ParsedRow>,
}

impl ParsedFile {
    pub fn valid_entries(&self) -> impl Iterator<Item = &ValidEntry> {
        self.rows.iter().filter_map(|row| match &row.outcome {
            RowOutcome::Valid(entry) => Some(entry),
            RowOutcome::Rejected(_) => None,
        })
    }

    pub fn total_seconds(&self) -> i64 {
        self.valid_entries().map(|entry| entry.duration_seconds).sum()
    }

    /// Seconds of entries marked billable; entries without the column count as not billable.
    pub fn billable_seconds(&self) -> i64 {
        self.valid_entries().filter(|entry| entry.billable == Some(true)).map(|entry| entry.duration_seconds).sum()
    }

    /// (entries with tags, sorted unique tags) over valid entries. Splitting on
    /// commas is an assumption until O1 (§1.2).
    pub fn tag_summary(&self) -> (usize, Vec<String>) {
        let mut tagged = 0;
        let mut unique = BTreeSet::new();
        for entry in self.valid_entries() {
            let tags = split_tags(&entry.tags_raw);
            if !tags.is_empty() {
                tagged += 1;
                unique.extend(tags);
            }
        }
        (tagged, unique.into_iter().collect())
    }
}

pub fn split_tags(raw: &str) -> Vec<String> {
    raw.split(',').map(str::trim).filter(|tag| !tag.is_empty()).map(str::to_owned).collect()
}

fn time_zone_database() -> &'static TimeZoneDatabase {
    // The bundled database (jiff-tzdb, pinned in Cargo.lock) keeps results
    // independent of the host and of TZDIR.
    static DATABASE: OnceLock<TimeZoneDatabase> = OnceLock::new();
    DATABASE.get_or_init(TimeZoneDatabase::bundled)
}

/// Resolves an IANA zone name; `None` for anything the bundled database lacks.
pub fn resolve_time_zone(name: &str) -> Option<TimeZone> {
    if name.is_empty() || name != name.trim() {
        return None;
    }
    time_zone_database().get(name).ok()
}

/// Parses a Toggl Detailed CSV export. `now_unix` bounds entry ends (§3.5).
pub fn parse_toggl_csv(bytes: &[u8], time_zone: &str, now_unix: i64) -> Result<ParsedFile, FileRejection> {
    if bytes.len() > MAX_FILE_BYTES {
        return Err(FileRejection::TooLarge { bytes: bytes.len() });
    }
    let zone = resolve_time_zone(time_zone).ok_or(FileRejection::UnknownTimeZone)?;
    let zone_name = zone.iana_name().unwrap_or(time_zone).to_owned();
    let text = decode(bytes)?;
    let raw_records = scan_records(text)?;
    let Some(header_raw) = raw_records.first() else { return Err(FileRejection::Empty) };
    if header_raw.fields > MAX_COLUMNS {
        return Err(FileRejection::TooManyColumns { found: header_raw.fields });
    }
    for record in &raw_records[1..] {
        if record.fields != header_raw.fields {
            return Err(FileRejection::FieldCountMismatch {
                line: record.start_line,
                expected: header_raw.fields,
                found: record.fields,
            });
        }
    }
    let data_rows = raw_records.len() - 1;
    if data_rows > MAX_DATA_ROWS {
        return Err(FileRejection::TooManyRows { found: data_rows });
    }
    let records = split_fields(text, &raw_records)?;
    let header = Header::parse(&records[0])?;
    header.ensure_single_person(&records[1..])?;

    let mut rows: Vec<ParsedRow> = records[1..]
        .iter()
        .zip(&raw_records[1..])
        .enumerate()
        .map(|(index, (fields, raw))| parse_row(&header, fields, index + 1, raw.start_line, &zone, now_unix))
        .collect();
    reject_duplicates(&mut rows);
    reject_overlaps(&mut rows);

    Ok(ParsedFile {
        file_sha256: format!("{:x}", Sha256::digest(bytes)),
        time_zone: zone_name,
        has_billable_column: header.index(Column::Billable).is_some(),
        has_toggl_id_column: header.index(Column::TogglId).is_some(),
        ignored_columns: header.ignored,
        rows,
    })
}

fn decode(bytes: &[u8]) -> Result<&str, FileRejection> {
    // UTF-32 LE (FF FE 00 00) starts like UTF-16 LE, so both prefixes cover it.
    let foreign_bom: [&[u8]; 3] = [&[0xFF, 0xFE], &[0xFE, 0xFF], &[0x00, 0x00, 0xFE, 0xFF]];
    if foreign_bom.iter().any(|bom| bytes.starts_with(bom)) {
        return Err(FileRejection::UnsupportedEncodingBom);
    }
    if bytes.contains(&0) {
        return Err(FileRejection::NulByte);
    }
    let body = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    let text = std::str::from_utf8(body).map_err(|_| FileRejection::NotUtf8)?;
    if text.is_empty() {
        return Err(FileRejection::Empty);
    }
    Ok(text)
}

/// Byte range and shape of one record found by the strict scanner.
#[derive(Clone, Copy, Debug)]
struct RawRecord {
    start_line: usize,
    fields: usize,
}

/// Strict RFC 4180 scan (comma, `"` doubled inside quotes, CRLF or LF).
///
/// The `csv` crate is deliberately lenient: it accepts an unclosed quote at the
/// end of input, a quote inside an unquoted field and text after a closing
/// quote, and skips empty lines (csv-core 0.1.13, `transition_nfa`). Each of
/// those would silently change the data, so this pass refuses them first.
fn scan_records(text: &str) -> Result<Vec<RawRecord>, FileRejection> {
    #[derive(Clone, Copy, PartialEq)]
    enum State {
        FieldStart,
        Unquoted,
        Quoted,
        QuoteInQuoted,
    }
    let bytes = text.as_bytes();
    let mut records = Vec::new();
    let mut state = State::FieldStart;
    let mut line = 1;
    let mut record_start = 0;
    let mut record_line = 1;
    let mut fields = 1;
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        let ends_record = state != State::Quoted && (byte == b'\n' || byte == b'\r');
        if !ends_record && index - record_start >= MAX_RECORD_BYTES {
            return Err(FileRejection::RecordTooLong { line: record_line });
        }
        if state == State::Quoted {
            match byte {
                b'"' => state = State::QuoteInQuoted,
                b'\n' => line += 1,
                _ => {}
            }
            index += 1;
            continue;
        }
        match byte {
            b'"' => match state {
                State::FieldStart | State::QuoteInQuoted => state = State::Quoted,
                _ => return Err(FileRejection::StrayQuote { line }),
            },
            b',' => {
                fields += 1;
                state = State::FieldStart;
            }
            b'\r' | b'\n' => {
                let terminator = if byte == b'\n' {
                    1
                } else if bytes.get(index + 1) == Some(&b'\n') {
                    2
                } else {
                    return Err(FileRejection::BareCarriageReturn { line });
                };
                records.push(RawRecord { start_line: record_line, fields });
                index += terminator;
                line += 1;
                record_start = index;
                record_line = line;
                fields = 1;
                state = State::FieldStart;
                continue;
            }
            _ => match state {
                State::QuoteInQuoted => return Err(FileRejection::TextAfterClosingQuote { line }),
                _ => state = State::Unquoted,
            },
        }
        index += 1;
    }
    if state == State::Quoted {
        return Err(FileRejection::UnclosedQuote { line: record_line });
    }
    if record_start < bytes.len() {
        records.push(RawRecord { start_line: record_line, fields });
    }
    Ok(records)
}

/// Field values from the `csv` crate, cross-checked against the strict scan.
fn split_fields(text: &str, raw: &[RawRecord]) -> Result<Vec<Vec<String>>, FileRejection> {
    let mut reader = csv::ReaderBuilder::new().has_headers(false).flexible(false).from_reader(text.as_bytes());
    let mut records = Vec::with_capacity(raw.len());
    for record in reader.records() {
        let record = record.map_err(|_| FileRejection::InconsistentStructure)?;
        records.push(record.iter().map(str::to_owned).collect::<Vec<_>>());
    }
    let consistent = records.len() == raw.len() && records.iter().zip(raw).all(|(fields, raw)| fields.len() == raw.fields);
    if !consistent {
        return Err(FileRejection::InconsistentStructure);
    }
    Ok(records)
}

struct Header {
    positions: HashMap<Column, usize>,
    ignored: Vec<String>,
}

impl Header {
    fn parse(names: &[String]) -> Result<Self, FileRejection> {
        let mut positions = HashMap::new();
        let mut seen = HashSet::new();
        let mut ignored = Vec::new();
        for (position, raw_name) in names.iter().enumerate() {
            let name = raw_name.trim();
            if name.is_empty() {
                return Err(FileRejection::EmptyColumnName { position: position + 1 });
            }
            if !seen.insert(name.to_owned()) {
                return Err(FileRejection::DuplicateColumn { name: name.to_owned() });
            }
            match HEADER_ALIASES.iter().find(|(alias, _)| *alias == name) {
                Some((_, column)) => {
                    // Two aliases of one column (`End date` and `Stop date`) are a duplicate too.
                    if positions.insert(*column, position).is_some() {
                        return Err(FileRejection::DuplicateColumn { name: column.name().to_owned() });
                    }
                }
                None => ignored.push(name.to_owned()),
            }
        }
        if let Some(column) = REQUIRED_COLUMNS.iter().find(|column| !positions.contains_key(column)) {
            return Err(FileRejection::MissingColumn { column: *column });
        }
        Ok(Header { positions, ignored })
    }

    fn index(&self, column: Column) -> Option<usize> {
        self.positions.get(&column).copied()
    }

    fn value<'a>(&self, fields: &'a [String], column: Column) -> Option<&'a str> {
        self.index(column).map(|index| fields[index].as_str())
    }

    /// `User`/`Email` only prove the file belongs to one person; values are not kept.
    fn ensure_single_person(&self, rows: &[Vec<String>]) -> Result<(), FileRejection> {
        for column in [Column::User, Column::Email] {
            if let Some(index) = self.index(column) {
                let distinct: HashSet<&str> = rows.iter().map(|fields| fields[index].trim()).collect();
                if distinct.len() > 1 {
                    return Err(FileRejection::MultiplePeople { column });
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct LocalDateTime {
    year: i16,
    month: i8,
    day: i8,
    hour: i8,
    minute: i8,
    second: i8,
}

fn digits(value: &str) -> Option<u32> {
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse().ok()
}

/// O7: `YYYY-MM-DD` and 24-hour `HH:MM:SS`, nothing else.
fn parse_local(date: &str, time: &str) -> Option<LocalDateTime> {
    let (date_bytes, time_bytes) = (date.as_bytes(), time.as_bytes());
    if date_bytes.len() != 10 || date_bytes[4] != b'-' || date_bytes[7] != b'-' {
        return None;
    }
    if time_bytes.len() != 8 || time_bytes[2] != b':' || time_bytes[5] != b':' {
        return None;
    }
    let value = LocalDateTime {
        year: digits(&date[0..4])?.try_into().ok()?,
        month: digits(&date[5..7])?.try_into().ok()?,
        day: digits(&date[8..10])?.try_into().ok()?,
        hour: digits(&time[0..2])?.try_into().ok()?,
        minute: digits(&time[3..5])?.try_into().ok()?,
        second: digits(&time[6..8])?.try_into().ok()?,
    };
    if value.year < MIN_YEAR {
        return None;
    }
    // Validates day of month, leap years and hour/minute/second ranges.
    DateTime::new(value.year, value.month, value.day, value.hour, value.minute, value.second, 0).ok()?;
    Some(value)
}

/// `H+:MM:SS` in whole seconds; decimal hours are refused (they lose seconds).
fn parse_duration(value: &str) -> Result<i64, RowRejection> {
    if value.starts_with('-') {
        return Err(RowRejection::NegativeDuration);
    }
    let parts: Vec<&str> = value.split(':').collect();
    let [hours, minutes, seconds] = parts.as_slice() else { return Err(RowRejection::InvalidDuration) };
    if hours.len() > MAX_DURATION_HOUR_DIGITS || minutes.len() != 2 || seconds.len() != 2 {
        return Err(RowRejection::InvalidDuration);
    }
    let (Some(hours), Some(minutes), Some(seconds)) = (digits(hours), digits(minutes), digits(seconds)) else {
        return Err(RowRejection::InvalidDuration);
    };
    if minutes > 59 || seconds > 59 {
        return Err(RowRejection::InvalidDuration);
    }
    Ok(i64::from(hours) * 3600 + i64::from(minutes) * 60 + i64::from(seconds))
}

/// All UTC instants (seconds) that show `local` on a wall clock in `zone`:
/// none in a gap, two in a fold.
fn utc_candidates(zone: &TimeZone, local: LocalDateTime) -> Vec<i64> {
    let Ok(civil) = DateTime::new(local.year, local.month, local.day, local.hour, local.minute, local.second, 0) else {
        return Vec::new();
    };
    let offsets = match zone.to_ambiguous_timestamp(civil).offset() {
        AmbiguousOffset::Unambiguous { offset } => vec![offset],
        AmbiguousOffset::Gap { .. } => Vec::new(),
        AmbiguousOffset::Fold { before, after } => vec![before, after],
    };
    offsets.into_iter().filter_map(|offset| offset.to_timestamp(civil).ok()).map(|instant| instant.as_second()).collect()
}

fn valid_name(value: &str) -> bool {
    value.chars().count() <= MAX_NAME_CHARS && !value.chars().any(char::is_control)
}

fn valid_description(value: &str) -> bool {
    value.chars().count() <= MAX_DESCRIPTION_CHARS
        && !value.chars().any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t')
}

fn local_key(parts: [&str; 8]) -> String {
    let mut canonical = String::from(LOCAL_KEY_VERSION);
    for part in parts {
        canonical.push(KEY_SEPARATOR);
        canonical.push_str(part);
    }
    format!("{:x}", Sha256::digest(canonical.as_bytes()))
}

fn parse_row(
    header: &Header,
    fields: &[String],
    source_row: usize,
    source_line: usize,
    zone: &TimeZone,
    now_unix: i64,
) -> ParsedRow {
    let mut row = ParsedRow { source_row, source_line, local_key: None, toggl_id: None, outcome: RowOutcome::Rejected(RowRejection::InvalidDateTime) };
    match evaluate_row(header, fields, zone, now_unix, &mut row) {
        Ok(entry) => row.outcome = RowOutcome::Valid(entry),
        Err(rejection) => row.outcome = RowOutcome::Rejected(rejection),
    }
    row
}

/// Stages in the order of §3.7: format and both keys → time/DST → mapping.
/// Keys are written into `row` as soon as they are known.
fn evaluate_row(header: &Header, fields: &[String], zone: &TimeZone, now_unix: i64, row: &mut ParsedRow) -> Result<ValidEntry, RowRejection> {
    let value = |column: Column| header.value(fields, column).map(str::trim).unwrap_or("");

    // Format stage.
    if let Some(id) = header.value(fields, Column::TogglId).map(str::trim).filter(|id| !id.is_empty()) {
        if id.len() > MAX_TOGGL_ID_DIGITS || !id.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(RowRejection::InvalidTogglId);
        }
        row.toggl_id = Some(id.to_owned());
    }
    let (start_date, start_time) = (value(Column::StartDate), value(Column::StartTime));
    let (end_date, end_time, duration_text) = (value(Column::EndDate), value(Column::EndTime), value(Column::Duration));
    if end_date.is_empty() || end_time.is_empty() || duration_text.is_empty() {
        return Err(RowRejection::MissingEnd);
    }
    let start = parse_local(start_date, start_time).ok_or(RowRejection::InvalidDateTime)?;
    let end = parse_local(end_date, end_time).ok_or(RowRejection::InvalidDateTime)?;
    let duration = parse_duration(duration_text)?;
    let (client, project) = (value(Column::Client), value(Column::Project));
    let task = value(Column::Task);
    for (column, name) in [(Column::Client, client), (Column::Project, project), (Column::Task, task)] {
        if !valid_name(name) {
            return Err(RowRejection::InvalidName { column });
        }
    }
    let raw_description = header.value(fields, Column::Description).unwrap_or("");
    let description = raw_description.replace("\r\n", "\n").trim().to_owned();
    if !valid_description(&description) {
        return Err(RowRejection::InvalidDescription);
    }
    let billable = match header.value(fields, Column::Billable) {
        None => None,
        Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "yes" => Some(true),
            "no" => Some(false),
            _ => return Err(RowRejection::InvalidBillable),
        },
    };
    // Every part is validated, so U+001F cannot occur inside one (names and
    // the description refuse control characters other than \n, \r, \t).
    let duration_key = duration.to_string();
    row.local_key = Some(local_key([start_date, start_time, end_date, end_time, &duration_key, client, project, &description]));

    // Time stage (§3.3–3.5).
    if duration == 0 {
        return Err(RowRejection::ZeroDuration);
    }
    let starts = utc_candidates(zone, start);
    let ends = utc_candidates(zone, end);
    if starts.is_empty() || ends.is_empty() {
        return Err(RowRejection::NonexistentLocalTime);
    }
    let pairs: Vec<(i64, i64)> = starts
        .iter()
        .flat_map(|start| ends.iter().map(move |end| (*start, *end)))
        .filter(|(start, end)| end - start == duration)
        .collect();
    let (start_unix, end_unix) = match pairs.as_slice() {
        [] => return Err(RowRejection::DurationMismatch),
        [pair] => *pair,
        _ => return Err(RowRejection::AmbiguousLocalTime),
    };
    if end_unix > now_unix {
        return Err(RowRejection::EndInFuture);
    }

    // Mapping stage, parser part (§2: D5/D12 require client and project).
    if project.is_empty() {
        return Err(RowRejection::MissingProject);
    }
    if client.is_empty() {
        return Err(RowRejection::MissingClient);
    }

    Ok(ValidEntry {
        client: client.to_owned(),
        project: project.to_owned(),
        task: (!task.is_empty()).then(|| task.to_owned()),
        description,
        billable,
        tags_raw: header.value(fields, Column::Tags).map(str::trim).unwrap_or("").to_owned(),
        start_unix,
        end_unix,
        duration_seconds: duration,
        local_start: format!("{start_date} {start_time}"),
        local_end: format!("{end_date} {end_time}"),
    })
}

/// R10: rows sharing a local key or a Toggl ID are all rejected, whatever their
/// own status, so a later import cannot pick one of them by accident.
fn reject_duplicates(rows: &mut [ParsedRow]) {
    let mut groups: HashMap<(u8, &str), Vec<usize>> = HashMap::new();
    for (index, row) in rows.iter().enumerate() {
        if let Some(key) = &row.local_key {
            groups.entry((0, key.as_str())).or_default().push(index);
        }
        if let Some(id) = &row.toggl_id {
            groups.entry((1, id.as_str())).or_default().push(index);
        }
    }
    let mut partner: Vec<Option<usize>> = vec![None; rows.len()];
    for members in groups.values().filter(|members| members.len() > 1) {
        for &member in members {
            let other = members.iter().copied().find(|&other| other != member).expect("group has two members");
            // Lowest partner across both key kinds, so the message does not depend on hash order.
            let other_row = rows[other].source_row;
            partner[member] = Some(partner[member].map_or(other_row, |current| current.min(other_row)));
        }
    }
    for (row, other) in rows.iter_mut().zip(partner) {
        if let (Some(other_row), RowOutcome::Valid(_)) = (other, &row.outcome) {
            row.outcome = RowOutcome::Rejected(RowRejection::DuplicateInFile { other_row });
        }
    }
}

/// D10 inside the file, half-open intervals: every accepted row that overlaps
/// another accepted row is rejected; no "winner" is chosen.
fn reject_overlaps(rows: &mut [ParsedRow]) {
    let mut intervals: Vec<(i64, i64, usize)> = rows
        .iter()
        .enumerate()
        .filter_map(|(index, row)| match &row.outcome {
            RowOutcome::Valid(entry) => Some((entry.start_unix, entry.end_unix, index)),
            RowOutcome::Rejected(_) => None,
        })
        .collect();
    intervals.sort_unstable();
    let mut partner: Vec<Option<usize>> = vec![None; rows.len()];
    // Earlier rows (start <= this start) overlap iff the largest earlier end is
    // after this start; later rows overlap iff the next start is before this end.
    let mut latest_end: Option<(i64, usize)> = None;
    for position in 0..intervals.len() {
        let (start, end, index) = intervals[position];
        if let Some((earlier_end, earlier_index)) = latest_end {
            if earlier_end > start {
                partner[index] = Some(earlier_index);
            }
        }
        if let Some(&(next_start, _, next_index)) = intervals.get(position + 1) {
            if next_start < end && partner[index].is_none() {
                partner[index] = Some(next_index);
            }
        }
        if latest_end.map_or(true, |(latest, _)| end > latest) {
            latest_end = Some((end, index));
        }
    }
    for index in 0..rows.len() {
        if let Some(other) = partner[index] {
            let other_row = rows[other].source_row;
            rows[index].outcome = RowOutcome::Rejected(RowRejection::OverlapInFile { other_row });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const FIXTURE: &[u8] = include_bytes!("../../docs/fixtures/toggl-detailed-synthetic.csv");
    const FIXTURE_WITH_ID: &[u8] = include_bytes!("../../docs/fixtures/toggl-detailed-synthetic-with-id.csv");
    const WARSAW: &str = "Europe/Warsaw";
    /// 2026-11-28T00:00:00Z, after every fixture entry.
    const NOW: i64 = 1_795_824_000;

    fn parse(bytes: &[u8], zone: &str) -> ParsedFile {
        parse_toggl_csv(bytes, zone, NOW).expect("file accepted")
    }

    fn refuse(bytes: &[u8]) -> FileRejection {
        parse_toggl_csv(bytes, WARSAW, NOW).expect_err("file refused")
    }

    fn utc(seconds: i64) -> String {
        chrono::DateTime::from_timestamp(seconds, 0).expect("valid instant").format("%Y-%m-%dT%H:%M:%SZ").to_string()
    }

    fn entry(file: &ParsedFile, record: usize) -> &ValidEntry {
        match &file.rows[record - 1].outcome {
            RowOutcome::Valid(entry) => entry,
            RowOutcome::Rejected(rejection) => panic!("record {record} rejected: {rejection:?}"),
        }
    }

    fn rejection(file: &ParsedFile, record: usize) -> RowRejection {
        match &file.rows[record - 1].outcome {
            RowOutcome::Rejected(rejection) => rejection.clone(),
            RowOutcome::Valid(entry) => panic!("record {record} accepted: {entry:?}"),
        }
    }

    fn valid_records(file: &ParsedFile) -> Vec<usize> {
        file.rows.iter().filter(|row| matches!(row.outcome, RowOutcome::Valid(_))).map(|row| row.source_row).collect()
    }

    fn keys(file: &ParsedFile) -> Vec<Option<String>> {
        file.rows.iter().map(|row| row.local_key.clone()).collect()
    }

    /// Splits entries at local midnights, as `reportByDay` (TECH-09) does.
    fn daily_totals(file: &ParsedFile, zone: &str) -> BTreeMap<String, i64> {
        let zone = resolve_time_zone(zone).expect("zone");
        let midnight = |date: chrono::NaiveDate| {
            let local = parse_local(&date.format("%Y-%m-%d").to_string(), "00:00:00").expect("date");
            let candidates = utc_candidates(&zone, local);
            assert_eq!(candidates.len(), 1, "midnight of {date} is unambiguous");
            candidates[0]
        };
        let mut totals = BTreeMap::new();
        for entry in file.valid_entries() {
            let mut day = chrono::NaiveDate::parse_from_str(&entry.local_start[..10], "%Y-%m-%d").expect("date");
            let last = chrono::NaiveDate::parse_from_str(&entry.local_end[..10], "%Y-%m-%d").expect("date");
            while day <= last {
                let next = day.succ_opt().expect("next day");
                let from = entry.start_unix.max(midnight(day));
                let to = entry.end_unix.min(midnight(next));
                if to > from {
                    *totals.entry(day.format("%d.%m").to_string()).or_insert(0) += to - from;
                }
                day = next;
            }
        }
        totals
    }

    const HEADER: &str = "Client,Project,Task,Description,Billable,Start date,Start time,End date,End time,Duration,Tags";

    fn file(header: &str, rows: &[&str]) -> Vec<u8> {
        let mut text = String::from(header);
        for row in rows {
            text.push('\n');
            text.push_str(row);
        }
        text.push('\n');
        text.into_bytes()
    }

    fn single(row: &str) -> ParsedFile {
        parse(&file(HEADER, &[row]), WARSAW)
    }

    fn single_rejection(row: &str) -> RowRejection {
        rejection(&single(row), 1)
    }

    fn single_rejection_of(bytes: &[u8]) -> RowRejection {
        rejection(&parse(bytes, WARSAW), 1)
    }

    const GOOD_ROW: &str = "Klient,Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,";

    #[test]
    fn fixtures_are_checked_out_byte_exact() {
        // .gitattributes `docs/fixtures/*.csv -text`: CRLF on checkout would change file_sha256.
        assert!(!FIXTURE.contains(&b'\r') && !FIXTURE_WITH_ID.contains(&b'\r'));
        assert_eq!(parse(FIXTURE, WARSAW).file_sha256, "43ec1ff7415ff157485a8a63e70e556f97d2a37813812ff04e93bbd68fb72962");
        assert_eq!(parse(FIXTURE_WITH_ID, WARSAW).file_sha256, "0ab785d5ec9de0f04c12c2d1f542bc3577a552b15936ebf8db64b9ae36f71d03");
    }

    #[test]
    fn warsaw_fixture_matches_section_8_1() {
        let file = parse(FIXTURE, WARSAW);
        assert_eq!(file.time_zone, WARSAW);
        assert_eq!(file.rows.len(), 18);
        assert!(file.has_billable_column);
        assert!(!file.has_toggl_id_column);
        assert!(file.ignored_columns.is_empty());
        assert_eq!(valid_records(&file), vec![1, 2, 3, 4, 5, 6, 9]);

        let expected = [
            (1, 5400, "2026-11-02T08:00:00Z", "2026-11-02T09:30:00Z"),
            (2, 1800, "2026-11-02T09:30:00Z", "2026-11-02T10:00:00Z"),
            (3, 8130, "2026-11-03T12:00:00Z", "2026-11-03T14:15:30Z"),
            (4, 2700, "2026-11-04T07:00:00Z", "2026-11-04T07:45:00Z"),
            (5, 7200, "2026-11-16T22:30:00Z", "2026-11-17T00:30:00Z"),
            (6, 7200, "2026-10-24T23:30:00Z", "2026-10-25T01:30:00Z"),
            (9, 5400, "2026-03-29T00:00:00Z", "2026-03-29T01:30:00Z"),
        ];
        for (record, seconds, start, end) in expected {
            let entry = entry(&file, record);
            assert_eq!(entry.duration_seconds, seconds, "record {record}");
            assert_eq!(entry.end_unix - entry.start_unix, seconds, "record {record}");
            assert_eq!((utc(entry.start_unix).as_str(), utc(entry.end_unix).as_str()), (start, end), "record {record}");
        }
        assert_eq!(file.total_seconds(), 37_830);
        assert_eq!(file.billable_seconds(), 20_730);

        assert_eq!(rejection(&file, 7), RowRejection::AmbiguousLocalTime);
        assert_eq!(rejection(&file, 8), RowRejection::NonexistentLocalTime);
        assert_eq!(rejection(&file, 10), RowRejection::OverlapInFile { other_row: 11 });
        assert_eq!(rejection(&file, 11), RowRejection::OverlapInFile { other_row: 10 });
        assert_eq!(rejection(&file, 12), RowRejection::ZeroDuration);
        assert_eq!(rejection(&file, 13), RowRejection::MissingProject);
        assert_eq!(rejection(&file, 14), RowRejection::MissingClient);
        assert_eq!(rejection(&file, 15), RowRejection::DurationMismatch);
        assert_eq!(rejection(&file, 16), RowRejection::DuplicateInFile { other_row: 17 });
        assert_eq!(rejection(&file, 17), RowRejection::DuplicateInFile { other_row: 16 });
        assert_eq!(rejection(&file, 18), RowRejection::MissingEnd);

        let days: Vec<(String, i64)> = daily_totals(&file, WARSAW).into_iter().collect();
        let expected_days = [("02.11", 7200), ("03.11", 8130), ("04.11", 2700), ("16.11", 1800), ("17.11", 5400), ("25.10", 7200), ("29.03", 5400)];
        assert_eq!(days, expected_days.map(|(day, seconds)| (day.to_owned(), seconds)).to_vec());

        // New objects on an empty database: 2 clients, 3 projects, 2 tasks (D7: projects per client).
        let clients: BTreeSet<_> = file.valid_entries().map(|e| e.client.clone()).collect();
        let projects: BTreeSet<_> = file.valid_entries().map(|e| (e.client.clone(), e.project.clone())).collect();
        let tasks: BTreeSet<_> = file.valid_entries().filter_map(|e| e.task.clone().map(|t| (e.client.clone(), e.project.clone(), t))).collect();
        assert_eq!((clients.len(), projects.len(), tasks.len()), (2, 3, 2));

        let (tagged, unique) = file.tag_summary();
        assert_eq!((tagged, unique), (2, vec!["pilne".to_owned(), "spotkanie".to_owned(), "zdalnie".to_owned()]));
        assert_eq!(entry(&file, 3).tags_raw, "pilne, zdalnie");

        assert_eq!(entry(&file, 2).description, "Przegląd, poprawki \"wersja 2\"");
        assert_eq!(entry(&file, 3).description, "Linia 1\nLinia 2");
        assert_eq!(entry(&file, 4).description, "=SUMA(A1:A9)");
        assert_eq!(entry(&file, 2).task, None);
        assert_eq!(entry(&file, 1).task.as_deref(), Some("Analiza"));
        assert_eq!(entry(&file, 1).billable, Some(true));
        assert_eq!(entry(&file, 2).billable, Some(false));
        assert_eq!(entry(&file, 5).local_start, "2026-11-16 23:30:00");
        assert_eq!(entry(&file, 5).local_end, "2026-11-17 01:30:00");

        // §1.3: record 4 starts on line 6 because record 3 spans two lines.
        let lines: Vec<usize> = file.rows.iter().map(|row| row.source_line).collect();
        assert_eq!(&lines[..5], &[2, 3, 4, 6, 7]);
        assert_eq!(lines[17], 20);
    }

    #[test]
    fn utc_fixture_resolves_differently_but_keeps_keys() {
        let warsaw = parse(FIXTURE, WARSAW);
        let file = parse(FIXTURE, "UTC");
        assert_eq!(file.time_zone, "UTC");
        assert_eq!(valid_records(&file), vec![1, 2, 3, 4, 5, 7]);
        assert_eq!(utc(entry(&file, 1).start_unix), "2026-11-02T09:00:00Z");
        assert_eq!(utc(entry(&file, 2).start_unix), "2026-11-02T10:30:00Z");
        assert_eq!(entry(&file, 7).duration_seconds, 900);
        for record in [6, 8, 9] {
            assert_eq!(rejection(&file, record), RowRejection::DurationMismatch, "record {record}");
        }
        assert_eq!(file.total_seconds(), 26_130);
        // §4.1: the fingerprint comes from local values, so it does not depend on the zone (B1).
        assert_eq!(keys(&file), keys(&warsaw));
        assert_eq!(file.file_sha256, warsaw.file_sha256);
    }

    #[test]
    fn local_keys_cover_every_well_formed_row() {
        let file = parse(FIXTURE, WARSAW);
        let keys = keys(&file);
        assert!(keys[..17].iter().all(Option::is_some), "records 1–17 have a fingerprint");
        assert_eq!(keys[17], None, "record 18 has no end");
        assert_eq!(keys[15], keys[16], "records 16 and 17 are identical");
        let distinct: HashSet<_> = keys[..16].iter().collect();
        assert_eq!(distinct.len(), 16);
        assert!(keys[0].as_ref().is_some_and(|key| key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit())));
    }

    #[test]
    fn local_key_is_the_documented_sha256() {
        let file = parse(FIXTURE, WARSAW);
        let canonical = "toggl-csv/v3\u{1F}2026-11-02\u{1F}09:00:00\u{1F}2026-11-02\u{1F}10:30:00\u{1F}5400\u{1F}Klient Alfa (fikcyjny)\u{1F}Projekt Orion\u{1F}Spotkanie startowe";
        assert_eq!(file.rows[0].local_key.as_deref(), Some(format!("{:x}", Sha256::digest(canonical.as_bytes()))).as_deref());
    }

    #[test]
    fn export_with_id_has_the_same_fingerprints_s1_to_s7() {
        // B2: hiding or adding the ID column must not change the local key.
        for zone in [WARSAW, "UTC"] {
            let plain = parse(FIXTURE, zone);
            let with_id = parse(FIXTURE_WITH_ID, zone);
            assert!(with_id.has_toggl_id_column);
            assert!(with_id.ignored_columns.is_empty());
            assert_eq!(keys(&with_id), keys(&plain), "{zone}");
            let outcomes = |file: &ParsedFile| file.rows.iter().map(|row| row.outcome.clone()).collect::<Vec<_>>();
            assert_eq!(outcomes(&with_id), outcomes(&plain), "{zone}");
            let ids: Vec<_> = with_id.rows.iter().map(|row| row.toggl_id.clone()).collect();
            let expected: Vec<_> = (900_001..=900_018).map(|id: u32| Some(id.to_string())).collect();
            assert_eq!(ids, expected);
            assert!(plain.rows.iter().all(|row| row.toggl_id.is_none()));
            assert_ne!(with_id.file_sha256, plain.file_sha256);
        }
    }

    #[test]
    fn changed_description_keeps_the_id_and_changes_the_fingerprint_s6() {
        let original = parse(FIXTURE_WITH_ID, WARSAW);
        let text = std::str::from_utf8(FIXTURE_WITH_ID).unwrap().replacen("Spotkanie startowe", "Spotkanie startowe (zmienione)", 1);
        let changed = parse(text.as_bytes(), WARSAW);
        assert_eq!(changed.rows[0].toggl_id.as_deref(), Some("900001"));
        assert_ne!(changed.rows[0].local_key, original.rows[0].local_key);
        assert_eq!(keys(&changed)[1..], keys(&original)[1..]);
        assert_eq!(changed.total_seconds(), 37_830);
    }

    #[test]
    fn crlf_and_bom_variants_give_identical_results() {
        let base = parse(FIXTURE, WARSAW);
        let text = std::str::from_utf8(FIXTURE).unwrap();
        let crlf = text.replace('\n', "\r\n").into_bytes();
        let mut bom = vec![0xEF, 0xBB, 0xBF];
        bom.extend_from_slice(FIXTURE);
        let mut bom_crlf = vec![0xEF, 0xBB, 0xBF];
        bom_crlf.extend_from_slice(&crlf);
        for variant in [crlf, bom, bom_crlf] {
            let file = parse(&variant, WARSAW);
            assert_eq!(file.rows, base.rows, "rows, keys and the CRLF → LF description of record 3");
            assert_ne!(file.file_sha256, base.file_sha256);
        }
        // Without a final newline the last record is still read.
        let trimmed = &FIXTURE[..FIXTURE.len() - 1];
        assert_eq!(parse(trimmed, WARSAW).rows, base.rows);
    }

    #[test]
    fn refuses_files_with_wrong_encoding() {
        let mut utf16 = vec![0xFF, 0xFE];
        utf16.extend("Client".encode_utf16().flat_map(u16::to_le_bytes));
        assert_eq!(refuse(&utf16), FileRejection::UnsupportedEncodingBom);
        assert_eq!(refuse(&[0xFE, 0xFF, 0x00, 0x43]), FileRejection::UnsupportedEncodingBom);
        assert_eq!(refuse(&[0xFF, 0xFE, 0x00, 0x00, 0x43, 0, 0, 0]), FileRejection::UnsupportedEncodingBom);
        assert_eq!(refuse(&[0x00, 0x00, 0xFE, 0xFF]), FileRejection::UnsupportedEncodingBom);
        let mut nul = file(HEADER, &[GOOD_ROW]);
        nul.insert(20, 0);
        assert_eq!(refuse(&nul), FileRejection::NulByte);
        let mut latin2 = file(HEADER, &[GOOD_ROW]);
        latin2.extend_from_slice(&[0xB1, b'\n']);
        assert_eq!(refuse(&latin2), FileRejection::NotUtf8);
        assert_eq!(refuse(b""), FileRejection::Empty);
        assert_eq!(refuse(&[0xEF, 0xBB, 0xBF]), FileRejection::Empty);
    }

    #[test]
    fn refuses_malformed_csv_structure() {
        let unclosed = file(HEADER, &[GOOD_ROW, "Klient,Projekt,,\"Opis bez końca,No,2026-11-03,09:00:00,2026-11-03,10:00:00,01:00:00,"]);
        assert_eq!(refuse(&unclosed), FileRejection::UnclosedQuote { line: 3 });
        let stray = file(HEADER, &["Klient,Projekt,,Op\"is,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,"]);
        assert_eq!(refuse(&stray), FileRejection::StrayQuote { line: 2 });
        let after = file(HEADER, &["Klient,Projekt,,\"Opis\"x,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,"]);
        assert_eq!(refuse(&after), FileRejection::TextAfterClosingQuote { line: 2 });
        let bare_cr = format!("{HEADER}\r{GOOD_ROW}\n").into_bytes();
        assert_eq!(refuse(&bare_cr), FileRejection::BareCarriageReturn { line: 1 });
        let extra = file(HEADER, &[&format!("{GOOD_ROW},nadmiar")]);
        assert_eq!(refuse(&extra), FileRejection::FieldCountMismatch { line: 2, expected: 11, found: 12 });
        let missing = file(HEADER, &["Klient,Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00"]);
        assert_eq!(refuse(&missing), FileRejection::FieldCountMismatch { line: 2, expected: 11, found: 10 });
        // The csv crate would skip an empty line; RFC 4180 makes it a one-field record.
        let blank = file(HEADER, &[GOOD_ROW, "", GOOD_ROW]);
        assert_eq!(refuse(&blank), FileRejection::FieldCountMismatch { line: 3, expected: 11, found: 1 });
        // Quoted commas, doubled quotes and line breaks are data, not structure.
        let quoted = single("\"Klient, sp. z o.o.\",Projekt,,\"Opis \"\"A\"\"\r\nB\",No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,");
        assert_eq!(entry(&quoted, 1).client, "Klient, sp. z o.o.");
        assert_eq!(entry(&quoted, 1).description, "Opis \"A\"\nB");
    }

    #[test]
    fn enforces_size_row_record_and_column_limits() {
        assert_eq!(refuse(&vec![b'a'; MAX_FILE_BYTES + 1]), FileRejection::TooLarge { bytes: MAX_FILE_BYTES + 1 });

        let long_description = "x".repeat(MAX_RECORD_BYTES);
        let long = file(HEADER, &[&format!("Klient,Projekt,,\"{long_description}\",No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,")]);
        assert_eq!(refuse(&long), FileRejection::RecordTooLong { line: 2 });
        // Exactly 64 KiB (without the terminator) is still accepted as a record.
        let prefix = "Klient,Projekt,,\"";
        let suffix = "\",No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,";
        let filler = "x".repeat(MAX_RECORD_BYTES - prefix.len() - suffix.len());
        let exact = file(HEADER, &[&format!("{prefix}{filler}{suffix}")]);
        assert_eq!(single_rejection_of(&exact), RowRejection::InvalidDescription);
        let mut over = exact.clone();
        over.insert(HEADER.len() + 1 + prefix.len(), b'x');
        assert_eq!(refuse(&over), FileRejection::RecordTooLong { line: 2 });

        let columns: Vec<String> = (1..=MAX_COLUMNS + 1).map(|n| format!("Kolumna {n}")).collect();
        assert_eq!(refuse(&file(&columns.join(","), &[])), FileRejection::TooManyColumns { found: MAX_COLUMNS + 1 });

        let row = "Klient,Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,";
        let at_limit = file(HEADER, &vec![row; MAX_DATA_ROWS]);
        let accepted = parse(&at_limit, WARSAW);
        assert_eq!(accepted.rows.len(), MAX_DATA_ROWS);
        assert!(accepted.rows.iter().all(|row| matches!(row.outcome, RowOutcome::Rejected(RowRejection::DuplicateInFile { .. }))));
        let over_limit = file(HEADER, &vec![row; MAX_DATA_ROWS + 1]);
        assert_eq!(refuse(&over_limit), FileRejection::TooManyRows { found: MAX_DATA_ROWS + 1 });
    }

    #[test]
    fn header_is_matched_by_name_on_a_closed_list() {
        // Order does not matter; aliases and unknown columns are reported.
        let shuffled = "Duration,Tags,Amount,Stop time,Stop date,Start time,Start date,Billable,Description,Task,Project,Client";
        let file_shuffled = parse(&file(shuffled, &["01:00:00,,12.50,10:00:00,2026-11-02,09:00:00,2026-11-02,No,Opis,,Projekt,Klient"]), WARSAW);
        let reference = single(GOOD_ROW);
        assert_eq!(file_shuffled.rows, reference.rows);
        assert_eq!(file_shuffled.ignored_columns, vec!["Amount".to_owned()]);

        let without = |column: &str| HEADER.split(',').filter(|name| *name != column).collect::<Vec<_>>().join(",");
        for column in REQUIRED_COLUMNS {
            let header = without(column.name());
            assert_eq!(refuse(&file(&header, &[])), FileRejection::MissingColumn { column: *column }, "{}", column.name());
        }
        assert_eq!(
            refuse(&file(&format!("{HEADER},Client"), &[])),
            FileRejection::DuplicateColumn { name: "Client".to_owned() }
        );
        assert_eq!(
            refuse(&file(&format!("{HEADER},Stop date"), &[])),
            FileRejection::DuplicateColumn { name: "End date".to_owned() }
        );
        assert_eq!(refuse(&file(&format!("{HEADER},"), &[])), FileRejection::EmptyColumnName { position: 12 });
        // A file re-saved with semicolons has one unknown column.
        assert_eq!(refuse(&file(&HEADER.replace(',', ";"), &[])), FileRejection::MissingColumn { column: Column::Client });
        // Names are case-sensitive: no guessing.
        assert_eq!(refuse(&file(&HEADER.replace("Client", "client"), &[])), FileRejection::MissingColumn { column: Column::Client });
        // Header only: nothing to import, not an error.
        assert!(parse(&file(HEADER, &[]), WARSAW).rows.is_empty());
    }

    #[test]
    fn missing_billable_column_is_reported_not_decided_o13() {
        let header = HEADER.replace(",Billable", "");
        let parsed = parse(&file(&header, &["Klient,Projekt,,Opis,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,"]), WARSAW);
        assert!(!parsed.has_billable_column);
        assert_eq!(entry(&parsed, 1).billable, None);
        assert_eq!(parsed.billable_seconds(), 0);
        assert_eq!(parsed.total_seconds(), 3600);
    }

    #[test]
    fn refuses_files_of_several_people() {
        let header = format!("User,Email,{HEADER}");
        let one = file(&header, &[&format!("A,a@example.invalid,{GOOD_ROW}"), &format!(" A ,a@example.invalid,{GOOD_ROW}")]);
        assert_eq!(parse(&one, WARSAW).rows.len(), 2);
        let two = file(&header, &[&format!("A,a@example.invalid,{GOOD_ROW}"), &format!("A,b@example.invalid,{GOOD_ROW}")]);
        assert_eq!(refuse(&two), FileRejection::MultiplePeople { column: Column::Email });
    }

    #[test]
    fn refuses_unknown_time_zones() {
        for zone in ["", "Mars/Olympus", " Europe/Warsaw", "+01:00"] {
            assert_eq!(parse_toggl_csv(FIXTURE, zone, NOW).unwrap_err(), FileRejection::UnknownTimeZone, "{zone:?}");
        }
    }

    #[test]
    fn accepts_only_iso_dates_and_24_hour_times_o7() {
        assert!(matches!(single(GOOD_ROW).rows[0].outcome, RowOutcome::Valid(_)));
        for (start_date, start_time) in [
            ("02.11.2026", "09:00:00"),
            ("11/02/2026", "09:00:00"),
            ("2026-11-2", "09:00:00"),
            ("2026-02-30", "09:00:00"),
            ("1969-12-31", "09:00:00"),
            ("2026-11-02", "9:00:00"),
            ("2026-11-02", "09:00"),
            ("2026-11-02", "24:00:00"),
            ("2026-11-02", "09:00:00 AM"),
            ("2026-11-02", "09:60:00"),
        ] {
            let row = format!("Klient,Projekt,,Opis,No,{start_date},{start_time},2026-11-02,10:00:00,01:00:00,");
            assert_eq!(single_rejection(&row), RowRejection::InvalidDateTime, "{start_date} {start_time}");
        }
    }

    #[test]
    fn duration_must_be_whole_seconds_and_match_exactly_o8() {
        let with_duration = |duration: &str| format!("Klient,Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,{duration},");
        assert_eq!(entry(&single(&with_duration("1:00:00")), 1).duration_seconds, 3600);
        for duration in ["1.00", "1,00", "01:00", "01:00:00.0", "1:60:00", "1:00:60", "01:0:00", "1234567:00:00", "1h"] {
            assert_eq!(single_rejection(&with_duration(&format!("\"{duration}\""))), RowRejection::InvalidDuration, "{duration}");
        }
        assert_eq!(single_rejection(&with_duration("-01:00:00")), RowRejection::NegativeDuration);
        assert_eq!(single_rejection(&with_duration("00:59:59")), RowRejection::DurationMismatch);
        assert_eq!(single_rejection(&with_duration("01:00:01")), RowRejection::DurationMismatch);
        // End before start on the wall clock with a positive duration.
        let backwards = "Klient,Projekt,,Opis,No,2026-11-02,10:00:00,2026-11-02,09:00:00,01:00:00,";
        assert_eq!(single_rejection(backwards), RowRejection::DurationMismatch);
        // More than 24 hours is allowed and is not split at midnight.
        let long = single("Klient,Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-03,11:00:00,26:00:00,");
        assert_eq!(entry(&long, 1).duration_seconds, 93_600);
    }

    #[test]
    fn rejects_running_and_future_entries() {
        for row in [
            "Klient,Projekt,,Opis,No,2026-11-02,09:00:00,,,,",
            "Klient,Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,,",
            "Klient,Projekt,,Opis,No,2026-11-02,09:00:00,,10:00:00,01:00:00,",
        ] {
            assert_eq!(single_rejection(row), RowRejection::MissingEnd, "{row}");
        }
        let future = "Klient,Projekt,,Opis,No,2026-11-28,00:30:00,2026-11-28,01:30:00,01:00:00,";
        assert_eq!(single_rejection(future), RowRejection::EndInFuture);
        // NOW is 01:00 local time; an entry ending exactly then is accepted.
        let at_now = "Klient,Projekt,,Opis,No,2026-11-28,00:00:00,2026-11-28,01:00:00,01:00:00,";
        assert_eq!(entry(&single(at_now), 1).end_unix, NOW);
    }

    #[test]
    fn validates_names_description_billable_and_id() {
        let name = "N".repeat(MAX_NAME_CHARS);
        assert!(matches!(single(&format!("{name},{name},{name},Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,")).rows[0].outcome, RowOutcome::Valid(_)));
        let too_long = format!("{name}N");
        for (column, row) in [
            (Column::Client, format!("{too_long},Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,")),
            (Column::Project, format!("Klient,{too_long},,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,")),
            (Column::Task, format!("Klient,Projekt,{too_long},Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,")),
            (Column::Client, "Kli\u{7}ent,Projekt,,Opis,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,".to_owned()),
        ] {
            assert_eq!(single_rejection(&row), RowRejection::InvalidName { column }, "{column:?}");
        }
        // Never truncated: 2000 characters pass, 2001 reject the row.
        let description = "ą".repeat(MAX_DESCRIPTION_CHARS);
        let ok = single(&format!("Klient,Projekt,,{description},No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,"));
        assert_eq!(entry(&ok, 1).description.chars().count(), MAX_DESCRIPTION_CHARS);
        let over = format!("Klient,Projekt,,{description}ą,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,");
        assert_eq!(single_rejection(&over), RowRejection::InvalidDescription);
        let control = "Klient,Projekt,,Op\u{1F}is,No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,";
        assert_eq!(single_rejection(control), RowRejection::InvalidDescription);
        assert_eq!(entry(&single("Klient,Projekt,,\"\tOpis\t\",No,2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,"), 1).description, "Opis");

        for (value, expected) in [("Yes", Some(true)), ("yes", Some(true)), ("NO", Some(false)), (" No ", Some(false))] {
            let row = format!("Klient,Projekt,,Opis,{value},2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,");
            assert_eq!(entry(&single(&row), 1).billable, expected, "{value}");
        }
        for value in ["", "y", "1", "true", "Tak"] {
            let row = format!("Klient,Projekt,,Opis,{value},2026-11-02,09:00:00,2026-11-02,10:00:00,01:00:00,");
            assert_eq!(single_rejection(&row), RowRejection::InvalidBillable, "{value:?}");
        }

        let header = format!("ID,{HEADER}");
        let ids = parse(&file(&header, &[&format!("abc,{GOOD_ROW}"), &format!(",{GOOD_ROW}"), &format!("{},{GOOD_ROW}", "9".repeat(21))]), WARSAW);
        assert_eq!(rejection(&ids, 1), RowRejection::InvalidTogglId);
        assert_eq!(ids.rows[1].toggl_id, None);
        assert_eq!(rejection(&ids, 3), RowRejection::InvalidTogglId);
    }

    #[test]
    fn duplicates_by_either_key_reject_all_copies_r10() {
        let header = format!("ID,{HEADER}");
        let other = "Klient,Projekt,,Inny opis,No,2026-11-03,09:00:00,2026-11-03,10:00:00,01:00:00,";
        let same_id = parse(&file(&header, &[&format!("7,{GOOD_ROW}"), &format!("7,{other}")]), WARSAW);
        assert_eq!(rejection(&same_id, 1), RowRejection::DuplicateInFile { other_row: 2 });
        assert_eq!(rejection(&same_id, 2), RowRejection::DuplicateInFile { other_row: 1 });
        let same_key = parse(&file(&header, &[&format!("7,{GOOD_ROW}"), &format!("8,{GOOD_ROW}")]), WARSAW);
        assert_eq!(rejection(&same_key, 1), RowRejection::DuplicateInFile { other_row: 2 });
        // A copy rejected for another reason still takes the valid copy with it
        // (the ID is read first, so it exists even for a row with a bad Billable value).
        let mixed = parse(&file(&header, &[&format!("7,{GOOD_ROW}"), &format!("7,{}", GOOD_ROW.replacen(",No,", ",Maybe,", 1))]), WARSAW);
        assert_eq!(rejection(&mixed, 2), RowRejection::InvalidBillable);
        assert_eq!(mixed.rows[1].toggl_id.as_deref(), Some("7"));
        assert_eq!(rejection(&mixed, 1), RowRejection::DuplicateInFile { other_row: 2 });
        // Without an ID, a row that fails format validation has no fingerprint and blocks nothing.
        let task = "T".repeat(MAX_NAME_CHARS + 1);
        let unkeyed = parse(&file(HEADER, &[GOOD_ROW, &GOOD_ROW.replacen(",,", &format!(",{task},"), 1)]), WARSAW);
        assert_eq!(rejection(&unkeyed, 2), RowRejection::InvalidName { column: Column::Task });
        assert_eq!(unkeyed.rows[1].local_key, None);
        assert_eq!(valid_records(&unkeyed), vec![1]);
    }

    #[test]
    fn overlaps_reject_every_member_and_allow_touching_d10() {
        let row = |start: &str, end: &str, duration: &str, description: &str| {
            format!("Klient,Projekt,,{description},No,2026-11-02,{start},2026-11-02,{end},{duration},")
        };
        let parsed = parse(
            &file(
                HEADER,
                &[
                    &row("09:00:00", "12:00:00", "03:00:00", "A"),
                    &row("10:00:00", "10:30:00", "00:30:00", "B"),
                    &row("11:00:00", "11:30:00", "00:30:00", "C"),
                    &row("12:00:00", "13:00:00", "01:00:00", "D"),
                    &row("13:00:00", "14:00:00", "01:00:00", "E"),
                    &row("13:30:00", "13:45:00", "00:15:00", "F"),
                ],
            ),
            WARSAW,
        );
        assert_eq!(rejection(&parsed, 1), RowRejection::OverlapInFile { other_row: 2 });
        assert_eq!(rejection(&parsed, 2), RowRejection::OverlapInFile { other_row: 1 });
        assert_eq!(rejection(&parsed, 3), RowRejection::OverlapInFile { other_row: 1 });
        assert_eq!(valid_records(&parsed), vec![4]);
        assert_eq!(rejection(&parsed, 5), RowRejection::OverlapInFile { other_row: 6 });
        assert_eq!(rejection(&parsed, 6), RowRejection::OverlapInFile { other_row: 5 });
        // Rows rejected earlier do not take part (fixture: record 15 vs nothing, record 12 zero).
        let zero_inside = parse(&file(HEADER, &[GOOD_ROW, &row("09:30:00", "09:30:00", "00:00:00", "Z")]), WARSAW);
        assert_eq!(valid_records(&zero_inside), vec![1]);
    }

    #[test]
    fn dst_rules_follow_section_3_3() {
        // Autumn fold, Warsaw: 02:00–02:59 occurs twice on 25.10.2026.
        let fold = |start: &str, end: &str, duration: &str| {
            single(&format!("Klient,Projekt,,Opis,No,2026-10-25,{start},2026-10-25,{end},{duration},"))
        };
        assert_eq!(rejection(&fold("02:10:00", "02:20:00", "00:10:00"), 1), RowRejection::AmbiguousLocalTime);
        let first_to_second = fold("02:50:00", "02:10:00", "00:20:00");
        assert_eq!(utc(entry(&first_to_second, 1).start_unix), "2026-10-25T00:50:00Z");
        assert_eq!(utc(entry(&first_to_second, 1).end_unix), "2026-10-25T01:10:00Z");
        assert_eq!(entry(&fold("02:10:00", "02:20:00", "01:10:00"), 1).duration_seconds, 4200);
        // Spring gap: 02:00–02:59 does not exist on 29.03.2026, also as the end.
        let gap_end = single("Klient,Projekt,,Opis,No,2026-03-29,01:30:00,2026-03-29,02:15:00,00:45:00,");
        assert_eq!(rejection(&gap_end, 1), RowRejection::NonexistentLocalTime);
        // Zero duration wins over time zone problems.
        let zero_gap = single("Klient,Projekt,,Opis,No,2026-03-29,02:30:00,2026-03-29,02:30:00,00:00:00,");
        assert_eq!(rejection(&zero_gap, 1), RowRejection::ZeroDuration);
    }

    #[test]
    fn messages_and_codes_are_defined() {
        let file = parse(FIXTURE, WARSAW);
        for row in &file.rows {
            if let RowOutcome::Rejected(rejection) = &row.outcome {
                assert!(!rejection.code().is_empty());
                assert!(!rejection.message(&file.time_zone).is_empty());
            }
        }
        assert_eq!(rejection(&file, 8).message(&file.time_zone), "Godzina nie istnieje w strefie Europe/Warsaw (zmiana czasu)");
        assert_eq!(rejection(&file, 13).message(WARSAW), "Brak projektu — wpis do wyjaśnienia");
        assert_eq!(FileRejection::MissingColumn { column: Column::StartDate }.message(), "Nieznany układ kolumn: brak Start date. Użyj oryginalnego pliku z Toggl.");
        assert_eq!(FileRejection::MultiplePeople { column: Column::Email }.message(), "Plik zawiera wpisy wielu osób.");
    }
}
