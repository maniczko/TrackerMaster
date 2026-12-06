# TrackerMaster — instrukcja instalacji i testów APK na Androidzie (poza Google Play)

Dokument przeznaczony jest dla testerów wewnętrznego pilotażu na telefonach z systemem **Android 11+ (ARM64 / `arm64-v8a`)**.

## 1. Wymagania urządzenia i pakietu

- **System:** Android 11 lub nowszy (`minSdkVersion = 30`), architektura `arm64-v8a`.
- **Identyfikator pakietu:** `pl.tracker.personal` (stały między aktualizacjami i wydaniami naprawczymi).
- **Wariant pakietu:** `release` (bez trybu debugowania), podpisany kluczem wydaniowym `apksigner`.
- **Uprawnienia:** praca w pełni offline w pamięci prywatnej aplikacji, bez logowania, bez telemetrii i bez uprawnień do kontaktów/lokalizacji/plików ogólnych. System może zapytać jedynie o zgodę na powiadomienia (Android 13+) oraz opcjonalną instalację z konkretnego źródła.

## 2. Pobranie i weryfikacja pliku APK

1. Pobierz pojedynczy plik `.apk` oraz dokument `METRYKA-WYDANIA.md` i `.apk.sha256` wyłącznie z uzgodnionego bezpiecznego kanału (np. firmowy SharePoint lub artefakt GitHub Actions CI).
2. Przed udostępnieniem wydania testerom właściciel publikacji weryfikuje podpis i sumę kontrolną:
   - `apksigner verify --verbose --print-certs <plik>.apk`
   - porównanie sumy **SHA-256** pliku `.apk` oraz odcisku certyfikatu **SHA-256** z `METRYKA-WYDANIA.md`.

## 3. Instalacja z pliku w systemowym instalatorze

1. Otwórz pobrany plik `.apk` z poziomu aplikacji **Pliki** lub przeglądarki na telefonie (bez Android Studio, bez ADB i bez Google Play).
2. Jeśli system Android po raz pierwszy zapyta o bezpieczeństwo źródła:
   - wybierz **Ustawienia** → włącz **Zezwalaj z tego źródła** wyłącznie dla tej jednej aplikacji (np. Pliki / Edge / Chrome), a następnie cofnij się i potwierdź **Zainstaluj**.
   - po zakończeniu instalacji możesz wyłączyć tę zgodę dla użytego źródła.
3. **Ważne zasady bezpieczeństwa:**
   - **Nie wyłączaj Google Play Protect.**
   - **Nie omijaj blokad MDM / polityk firmowych.**
   - Jeśli zobaczysz komunikat blokady instalacji ze strony administratora / MDM lub Play Protect, przerwij instalację, zanotuj dokładną treść komunikatu oraz SHA-256 pliku i zgłoś to administratorowi / właścicielowi wdrożenia.

## 4. Aktualizacja, wydanie naprawcze i podpis

- Kolejne aktualizacje i poprawki muszą mieć ten sam identyfikator `pl.tracker.personal`, wyższy numer `versionCode` oraz **ten sam certyfikat podpisu**. System zaktualizuje aplikację bez utraty klientów, projektów, wpisów, historii zmian ani aktywnego timera.
- **Uwaga do wersji próbnej CI (`ephemeral-pilot-trial`):** dopóki w repozytorium nie są skonfigurowane docelowe sekrety stałego klucza (`ANDROID_KEYSTORE_*`), każdy build próbny podpisany jest tymczasowym certyfikatem CI. Przejście z buildu próbnego na stały klucz wymaga wcześniejszego utworzenia zaszyfrowanej kopii `.tmbak` (patrz niżej), jednorazowego odinstalowania wersji próbnej i wgrania wersji stałej.

## 5. Praca offline, timer, eksport i zaszyfrowana kopia zapasowa

- **Praca w trybie samolotowym:** po zainstalowaniu aplikacja nie wymaga internetu — uruchom ją w trybie samolotowym, aby zweryfikować pełną pracę offline (pobranie pliku instalatora wymaga sieci, sama instalacja z pobranego pliku i działanie aplikacji działają bez sieci).
- **Timer przy wygaszonym ekranie, w tle i po restarcie:**
  - Podczas jednej sesji uruchomionego telefonu czas liczony jest zegarem monotonicznym systemu (`CLOCK_BOOTTIME` / `BOOT_COUNT`), więc blokada ekranu, Doze, zamknięcie aplikacji czy ręczna zmiana godziny nie zniekształcają pomiaru.
  - Po restarcie telefonu otwarty pomiar nie jest automatycznie doliczany — po uruchomieniu aplikacji podajesz faktyczny czas zakończenia do weryfikacji.
- **Eksport CSV i XLSX:** dostępny w sekcji Raport wyłącznie po jawnym wyborze **jednego klienta** i zakresu dat. Na Androidzie pliki zapisują się w folderze **`Pobrane/TrackerMaster/`** (bez dodatkowych uprawnień). Eksport nie jest szyfrowany i zawiera dane wybranego klienta.
- **Zaszyfrowana kopia zapasowa (`.tmbak`):** w sekcji **Dane i ustawienia → Kopia zapasowa** ustaw silne hasło (min. 8 znaków) i utwórz zaszyfrowaną kopię. Na Androidzie kopia zapisze się dodatkowo w `Pobrane/TrackerMaster/` — możesz ją przenieść na inny telefon lub odtworzyć na czystej instalacji przez **Przywróć kopię → Wybierz plik kopii**.

## 6. Karta odbioru na fizycznym telefonie

Przed dopuszczeniem do pracy na danych klientów wykonaj poniższe testy na danych fikcyjnych i zapisz wynik:

- **Model telefonu i wersja Androida:** `...`
- **Plik APK (`versionName` / `versionCode`):** `...`
- **SHA-256 pliku APK i tryb podpisu:** `...`
- [ ] Czysta instalacja z pobranego pliku APK i pierwszy start w **trybie samolotowym**
- [ ] Widoczna ikona aplikacji **„Pierścień”** i interfejs po polsku (w tym przy powiększonym tekście i TalkBack)
- [ ] Start timera → wygaszenie ekranu (min. 3–5 min) / zamknięcie z listy aplikacji / ręczna zmiana godziny → dokładny pomiar i Stop
- [ ] Restart telefonu przy uruchomionym timerze → ekran ręcznego potwierdzenia końca (bez cichego doliczenia)
- [ ] Zapis zaszyfrowanej kopii `.tmbak`, odrzucenie błędnego hasła bez naruszenia danych, odtworzenie na czystej instalacji
- [ ] Eksport CSV po wyborze jednego klienta do `Pobrane/TrackerMaster/` (brak eksportu bez klienta; brak wpisów innych klientów)
- [ ] Aktualizacja wyższym `versionCode` (tym samym kluczem) bez utraty danych + kontrola reakcji na uszkodzony APK / niezgodny podpis / blokadę
