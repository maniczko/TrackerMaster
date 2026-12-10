# TrackerMaster — MSIX do prywatnej dystrybucji w Microsoft Store (D11)

Zakres: **jeden** szablon manifestu, **jeden** skrypt pakujący, dwa warianty pakietu. Wariant testowy jest instalowany i testowany w CI. Produkcyjny kandydat Store jest budowany ręcznie z `main`. Nic tu nie jest podpisywane, przesyłane do Partner Center ani publikowane: zgłoszenie robi właściciel według runbooka niżej.

## Warianty i pliki

| Plik | Rola |
|---|---|
| `packaging/msix/AppxManifest.template.xml` | Jedyny szablon manifestu. Wartości `@…@` uzupełnia skrypt. |
| `packaging/msix/identities.json` | Jedyne źródło tożsamości: `test` (CI) i `store` (Partner Center). |
| `packaging/msix/New-TestMsix.ps1` | Jedyny skrypt pakujący: `-Variant Test` (domyślnie) lub `-Variant Store`. `-ManifestOnly` zapisuje sam manifest. |
| `packaging/msix/Test-MsixManifestParity.ps1` | Sprawdza, że manifest Store = manifest testowany (poza tożsamością i nazwami; brak `unvirtualizedResources` i wykluczeń wirtualizacji). |
| `packaging/msix/Test-MsixBuildProfileGuard.ps1` | Sprawdza na plikach syntetycznych, który build przyjmuje który wariant. |
| `packaging/msix/Get-AppVersion.ps1` | Wersja aplikacji (jedna w trzech plikach) i wersja pakietu Store. |
| `packaging/msix/Assert-GreenTestBuild.ps1` | Bramka kandydata: „Windows test build” musi być zielony na tym samym SHA. |
| `packaging/msix/Test-FrontendBuildProfile.ps1` | Sprawdza zbudowany frontend (`dist/`): produkcja bez banera „Wersja testowa.”. |
| `.github/workflows/windows-msix-store.yml` | Kandydat Store: tylko `workflow_dispatch` z `main`. |

| | **Test** | **Store (produkcja)** |
|---|---|---|
| Tożsamość | `TrackerMaster.TestOnly` | `vatlar.TrackerMaster`, `CN=EBE2824B-F077-49B4-A180-73C366094CBA`, `vatlar` (wartości z Partner Center podane przez właściciela 20.11.2026) |
| Build | `tauri.isolated.conf.json` + `VITE_TRACKER_TEST_MODE=1`, z banerem „Wersja testowa” | `tauri.conf.json`, bez trybu testowego i bez banera |
| Znacznik w EXE | `TRACKERMASTER_BUILD_PROFILE=testonly;` | `TRACKERMASTER_BUILD_PROFILE=production;` |
| Profil danych | `%USERPROFILE%\TrackerMaster\pl.tracker.personal.testonly` (migracja ze starszego `%APPDATA%\pl.tracker.personal.testonly`) | `%USERPROFILE%\TrackerMaster\pl.tracker.personal` (migracja ze starszego `%APPDATA%\pl.tracker.personal`) |
| Gdzie powstaje | każdy PR i `main`; instalowany w CI (`msix-lifecycle`: instalacja, aktualizacja, odinstalowanie, ponowna instalacja z zachowaniem danych i migracja ze starszego `%APPDATA%`; DEV-14 `-Mode Packaged`) | PR: pakowany **tylko do kontroli statycznej**, potem usuwany, bez artefaktu. Kandydat do Partner Center: tylko ręcznie z `main`. **Nigdy nie jest uruchamiany ani instalowany przez CI ani agentów.** |

Manifest Store różni się od testowanego tylko tymi polami:
- `Identity/@Name`, `Identity/@Publisher`, `PublisherDisplayName`, `DisplayName`, `Description`.

Oba warianty mają:
- `MinVersion 10.0.22000.0` (Windows 11, zgodnie z D11);
- brak `unvirtualizedResources`, `virtualization:ExcludedDirectories` i `desktop6:FileSystemWriteVirtualization`;
- wyłącznie jedno restricted capability: `rescap:runFullTrust`;
- tę samą deklarację autostartu.

Wartości manifestu Store nie mogą wskazywać profilu testowego ani danych fikcyjnych. Pilnuje tego `Test-MsixManifestParity.ps1` w CI na każdym PR. Zgodności tożsamości z rezerwacją w Partner Center nie da się sprawdzić z repozytorium (BLOCKED do zgłoszenia).

## Izolacja: który build trafia do którego pakietu

`build.rs` ustala efektywny identyfikator tak jak `tauri-build`: plik `tauri.conf.json` plus nakładka `TAURI_CONFIG` z `--config`. Następnie osadza w pliku EXE dokładnie jeden znacznik (reguły w `src-tauri/build_profile.rs`, testy jednostkowe w `main.rs`):

- `testonly` tylko dla `pl.tracker.personal.testonly` **i** `VITE_TRACKER_TEST_MODE=1`;
- `production` tylko dla `pl.tracker.personal` **i** braku trybu testowego;
- `mixed` dla każdej innej kombinacji, np. baner testowy z produkcyjnym katalogiem danych albo katalog testowy bez banera.

`New-TestMsix.ps1` pakuje:
- **Test** — tylko EXE z jedynym znacznikiem `testonly` (i literałem identyfikatora testowego);
- **Store** — tylko EXE z jedynym znacznikiem `production`.

Build `mixed`, dwa znaczniki albo brak znacznika odrzuca każdy wariant. Same literały identyfikatorów niczego nie dowodzą, bo kod produkcyjny zawiera oba.

Testy negatywne w CI (`windows-build.yml`, job `build`):
- **Store odrzuca build testowy:** prawdziwy EXE testowy, komunikat „not the production build”, pakiet nie powstaje.
- **Test odrzuca build produkcyjny:** prawdziwy EXE produkcyjny, komunikat „not the isolated test build”.
- **Build produkcyjny pakowany jako Store** w katalogu tymczasowym i sprawdzany statycznie: tożsamość, wersja, wyłącznie `rescap:runFullTrust` (brak `unvirtualizedResources` i wykluczeń wirtualizacji), SHA-256 EXE w pakiecie = zbudowany EXE. Następnie pakiet jest usuwany. Krok sprawdza też, że na runnerze nie powstał `%USERPROFILE%\TrackerMaster\pl.tracker.personal` ani `%APPDATA%\pl.tracker.personal` i nie ma zainstalowanego pakietu Store.
- **Macierz syntetyczna** (`Test-MsixBuildProfileGuard.ps1`): `testonly`, `production`, `mixed`, dwa znaczniki, brak znacznika.
- **Frontend** (`Test-FrontendBuildProfile.ps1`): znacznik w Rust i baner we frontendzie czytają tę samą zmienną w jednym buildzie, ale przyszły plik `.env` mógłby włączyć baner bez zmiany znacznika. Dlatego zbudowany `dist/` jest sprawdzany osobno:
  - frontend testowy musi zawierać „Wersja testowa.”, a kontrola produkcyjna musi go odrzucić (test negatywny);
  - frontend produkcyjny nie może go zawierać — na PR i w workflow Store.
- **Bramka kandydata** (`Assert-GreenTestBuild.ps1`): na PR sprawdzana jest strona fail closed. Odrzucony musi być nieznany commit oraz bieżący commit, bo jego job `build` jeszcze trwa.
- **Ten sam obraz runnera:** wszystkie joby „Windows test build” i kandydat Store są przypięte do `windows-2025` (dziś `windows-latest` = ten sam obraz `windows-2025-vs2026`). Kandydat zapisuje obraz w `candidate.txt` (`runner_image`).

**Paczka z tożsamością Store na PR (do akceptacji właściciela, review #99 N1):** od tej zmiany każdy PR, także z forka, tymczasowo pakuje build produkcyjny z tożsamością Store w `RUNNER_TEMP`. Paczka jest niepodpisana, nie jest artefaktem i jest kasowana. To świadome odejście od wcześniejszej reguły „na PR nie powstaje paczka z tożsamością Store”.

**Zasada bezpieczeństwa:** produkcyjnego EXE ani pakietu Store nie uruchamia ani nie instaluje żaden workflow ani agent. Weryfikacja wariantu produkcyjnego jest wyłącznie statyczna: zawartość binarki, manifest, hash.

## Autostart w pakiecie (DEV-18)

W pakiecie MSIX zapis do `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` jest wirtualizowany (kopia w hive pakietu), więc Windows go nie widzi przy logowaniu. Dlatego:

- **Pakiet (Test i Store):** szablon deklaruje jedno rozszerzenie `windows.startupTask` (`TaskId="TrackerMasterStartup"`, `Enabled="false"` — domyślnie wyłączone).
  - Aplikacja używa API WinRT `StartupTask` i za każdym razem czyta stan z systemu: `Disabled`, `Enabled`, `DisabledByUser`, `DisabledByPolicy`, `EnabledByPolicy`.
  - `DisabledByUser` oznacza wyłączenie w Ustawieniach → Aplikacje → Uruchamianie. Aplikacja nie może go cofnąć, więc UI wskazuje Ustawienia Windows.
  - Zadanie rejestruje się przy pierwszym uruchomieniu aplikacji przez użytkownika.
- **Build niepakowany:** wartość w `HKCU\…\Run` plus odczyt `StartupApproved\Run` (wyłączenie w Ustawieniach) i zasad `DisableCurrentUserRun`. Wartość tej samej nazwy wskazującą inny program aplikacja pokazuje i nigdy jej nie usuwa.
- UI zaznacza przełącznik tylko wtedy, gdy Windows zwraca stan włączony (fail closed). Uruchomienie przez autostart nie rozpoczyna pomiaru czasu. Nie jest potrzebny administrator.

`Test-MsixManifestParity.ps1` wymaga dokładnie jednej takiej deklaracji, z `Enabled="false"` i `TaskId` zgodnym z kodem.

`msix-lifecycle` sprawdza deklarację w zainstalowanym pakiecie testowym i uruchamia sondę testową (tylko build `testonly`): włączenie, ponowny odczyt, wyłączenie. Jeśli runner zwraca `DisabledByUser` lub `DisabledByPolicy`, krok kończy się jako BLOCKED, nie PASS. Faktycznego startu przy logowaniu na Windows 11 CI nie sprawdza (BLOCKED, odbiór ręczny).

Źródła Microsoft:
- https://learn.microsoft.com/en-us/uwp/api/windows.applicationmodel.startuptask
- https://learn.microsoft.com/en-us/uwp/schemas/appxpackage/uapmanifestschema/element-desktop-startuptask
- https://learn.microsoft.com/en-us/windows/msix/desktop/desktop-to-uwp-behind-the-scenes

## Wersje

Schemat (proponowany i pilnowany w CI, bez ustalania numeru wydania):

- **Wersja aplikacji** `MAJOR.MINOR.PATCH` jest jedna i ta sama w `package.json`, `src-tauri/tauri.conf.json` i `src-tauri/Cargo.toml`. Dziś to `0.1.0`. `Get-AppVersion.ps1` sprawdza zgodność trzech plików na każdym PR.
- **Wersja pakietu Store** = wersja aplikacji + `.0`, np. `0.1.0` → `0.1.0.0`. Czwarta część jest zarezerwowana dla Store i musi wynosić `0`. Workflow Store odrzuca `package_version` niezgodną z wersją aplikacji. Każdy kandydat wskazuje więc dokładnie jedną zrecenzowaną wersję aplikacji.
- **Nowe wydanie:**
  1. Podnieś wersję aplikacji w trzech plikach w osobnym, zrecenzowanym PR (numer wybiera właściciel).
  2. Po scaleniu zbuduj kandydata z `package_version` = nowa wersja + `.0`.
  3. Store dostarcza każdemu urządzeniu pakiet o najwyższej wersji. Aktualizacja musi więc mieć wersję wyższą niż pakiet już opublikowany. Niższa wersja służy wyłącznie do świadomego wycofania.
- **Pakiet Test** zachowuje własne wersje CI (`0.1.0.0` i aktualizacja `0.1.0.1`) i nie podlega temu schematowi.

## Kandydat Store: jak zbudować

1. Upewnij się, że `main` zawiera zrecenzowaną wersję aplikacji, którą chcesz zgłosić (sekcja „Wersje”). Poczekaj, aż „Windows test build” dla tego commita na `main` zakończy się na zielono.
2. GitHub → Actions → **TrackerMaster Store MSIX candidate** → *Run workflow* na gałęzi `main`, `package_version` = wersja aplikacji + `.0`.
3. Workflow:
   - **odmawia**, jeśli „Windows test build” na tym samym SHA nie jest zielony: brak przebiegu, przebieg w toku, czerwony lub ponowiony przebieg, który się nie udał. Wymagane joby: `build`, `windows-application`, `msix-lifecycle`. Token ma tylko uprawnienia do odczytu: `contents`, `actions`, `checks`;
   - sprawdza wersję i parytet manifestów;
   - buduje wersję produkcyjną (`npm run tauri -- build --no-bundle`, bez `--config` i bez `VITE_TRACKER_TEST_MODE`);
   - sprawdza, że zbudowany frontend (`dist/`) nie zawiera banera „Wersja testowa.”;
   - pakuje ją jako Store;
   - **niczego nie uruchamia ani nie instaluje**;
   - na końcu sprawdza, że `%USERPROFILE%\TrackerMaster\pl.tracker.personal` (i `%APPDATA%\pl.tracker.personal`) na runnerze nie powstał.
4. Wynik to artefakt `TrackerMaster-Store-candidate-<wersja>-src-<12 znaków SHA>-sha256-<16 znaków>`. W środku:
   - `TrackerMaster-Store-candidate-<wersja>-x64.msix`;
   - `candidate.txt`: `source_sha`, `package_version`, `app_version`, `sha256` pakietu, `executable_sha256`, tożsamość, `build_profile=production`, `frontend`, `tests` (zielony „Windows test build” na `source_sha`), `runner_image`, `data_profile=pl.tracker.personal`, `signed=no`, link do przebiegu.

   Te same wartości są w logu i w podsumowaniu przebiegu.
5. Przed przesłaniem porównaj SHA-256 pobranego pliku z `candidate.txt`, a `source_sha` ze zrecenzowanym commitem.

Pakiet jest **niepodpisany** i nie nadaje się do instalacji dwuklikiem; podpisuje go Microsoft Store po certyfikacji. Repozytorium i artefakty GitHub Actions są **publiczne** — nie są prywatnym kanałem dystrybucji.

## Runbook zgłoszenia w Partner Center (wykonuje właściciel)

Agenci nie logują się do Partner Center, niczego nie przesyłają ani nie podpisują. Nazwy sekcji według dokumentacji Microsoft (linki niżej).

1. **Kandydat:** zbuduj go i sprawdź hash (sekcja wyżej).
2. **Nowe zgłoszenie:** Partner Center → aplikacja zarezerwowana jako `TrackerMaster` → *Start submission*.
3. **Pricing and availability:**
   - w sekcji *Audience* wybierz **Private audience** i grupę znanych użytkowników z kontem właściciela (osobiste konto Microsoft — konto służbowe lub szkolne Microsoft Entra nie zadziała);
   - wycena: bezpłatna;
   - rynki według decyzji właściciela.
4. **Properties:** kategoria (np. *Productivity*), wsparcie i polityka prywatności. Aplikacja przechowuje dane wyłącznie lokalnie, w `%USERPROFILE%\TrackerMaster\pl.tracker.personal`, i nie wysyła ich do sieci.
5. **Age ratings:** kwestionariusz (brak treści użytkowników i komunikacji sieciowej).
6. **Packages:**
   - prześlij `TrackerMaster-Store-candidate-<wersja>-x64.msix` (jeśli Partner Center odrzuca ponowne użycie wersji `0.1.0.0` z odrzuconego zgłoszenia `1e341050-8bbd-450e-a74a-f956a6b9c378`, podnieś wersję aplikacji do `0.1.1` → `0.1.1.0` w osobnym PR przed zbudowaniem kandydata);
   - Partner Center sprawdza zgodność `Identity` (`vatlar.TrackerMaster`, wydawca `CN=EBE2824B-…`) z rezerwacją. Niezgodność zatrzyma zgłoszenie (to dziś BLOCKED);
   - rodzina urządzeń: Windows 11 Desktop.
7. **Store listings (pl-PL):**
   - opis (zgodny z `identities.json`: „TrackerMaster — osobisty rejestr czasu pracy”);
   - zrzuty ekranu — tylko z wersji testowej na danych fikcyjnych, nigdy z danymi klientów.
8. **Submission options → Notes for certification / Restricted capabilities:** manifest deklaruje **wyłącznie** `runFullTrust` (usunięto odrzucone w punkcie 10.6.3 uprawnienie `unvirtualizedResources`). Wklej uzasadnienie po angielsku poniżej.
9. **Wysłanie:** *Submit to the Store*.
10. **Pierwsza instalacja ze Store (Windows 11, konto z grupy Private audience):**
    1. Zrób kopię danych (sekcja „Dane”).
    2. Zainstaluj aplikację i uruchom ją raz.
    3. Sprawdź, że brak baneru „Wersja testowa”, baza powstała w `%USERPROFILE%\TrackerMaster\pl.tracker.personal`, a nie w `%LOCALAPPDATA%\Packages\vatlar.TrackerMaster_*\LocalCache\Roaming`.
    4. Zweryfikuj też R01 (konto spoza grupy nie widzi aplikacji).

### Uzasadnienie i notatka do certyfikacji Partner Center (do wklejenia, EN)

Manifest deklaruje wyłącznie **jedno** restricted capability (`runFullTrust`; `Test-MsixManifestParity.ps1` i `New-TestMsix.ps1` odrzucają każde inne, w tym `unvirtualizedResources`):

- **`runFullTrust`** — *TrackerMaster is a desktop (Win32) time-tracking application built with Tauri and packaged with the Desktop Bridge as a packagedClassicApp. It runs as a full-trust desktop process to manage a local SQLite database, a system tray icon, a global keyboard shortcut, and Windows power/idle notifications. It has no UWP app container entry point.*
- **Certification resubmission note (10.6.3 fix):** *Thank you for the review on submission `1e341050-8bbd-450e-a74a-f956a6b9c378`. We removed the `unvirtualizedResources` restricted capability and all `FileSystemWriteVirtualization` / `ExcludedDirectories` declarations from `AppxManifest.xml`. Only `runFullTrust` remains. User-created SQLite data and preferences are now stored under the user's own profile folder (`%USERPROFILE%\TrackerMaster\pl.tracker.personal`) outside `AppData` virtualization, with automatic safe migration from legacy `%APPDATA%\pl.tracker.personal` builds.*

## Dane: profil produkcyjny, migracja, aktualizacja i odinstalowanie

- **Lokalizacja danych produkcyjnych i testowych:**
  - Produkcja (Store oraz build niepakowany): `%USERPROFILE%\TrackerMaster\pl.tracker.personal` (rozwiązywane natywnie w UTF-16 przez `FOLDERID_Profile`, z obsługą polskich znaków w nazwie konta i domyślnymi prywatnymi uprawnieniami NTFS profilu użytkownika).
  - Test (`testonly`): `%USERPROFILE%\TrackerMaster\pl.tracker.personal.testonly` — całkowicie izolowany od produkcji.
  - Cache WebView2 (`EBWebView`) pozostaje osobno w `%LOCALAPPDATA%` / `LocalCache` pakietu (nie zawiera danych użytkownika i może zostać usunięty przy odinstalowaniu).
- **Bezpieczna migracja ze starszej lokalizacji (`%APPDATA%\<id>`):**
  - Przy uruchomieniu aplikacja sprawdza uprawnienia zapisu nowej lokalizacji, blokuje `instance.lock` zarówno w nowej lokalizacji, jak i ewentualnie istniejącej starszej (gdy działa starszy proces, uruchomienie zatrzymuje się bezpiecznie z komunikatem).
  - Jeśli istnieją dane wyłącznie w `%APPDATA%\<id>`, aplikacja kopiuje pliki SQLite (`tracker.sqlite3`, `-wal`, `-shm`, `-journal`) do katalogu roboczego `.migration-staging`, wykonuje spójny zrzut `VACUUM INTO`, weryfikuje go (`integrity_check`, schemat, `foreign_key_check`), zapisuje zweryfikowaną kopię bezpieczeństwa `backups/pre-migration-*.sqlite3`, przenosi atomowo ustawienia, dziennik zasilania, szkice (`entry-drafts`) oraz dotychczasowe kopie i atomowo zatwierdza bazę (`tracker.sqlite3`) oraz znacznik `.migration-complete.v1.json`.
  - **Stara kopia w `%APPDATA%\<id>` nie jest usuwana automatycznie**, dopóki nie powstanie zweryfikowany mechanizm jej usunięcia; znacznik odcisku zapobiega ponownej migracji przy zwykłych restartach.
  - **Przerwanie i błąd zapisu:** przed zmianami zapisywany jest znacznik `.migration-in-progress.v1.json`; przerwana migracja jest wznawiana przy kolejnym starcie (znacznik pamięta odcisk starszego profilu z chwili kopiowania; jeśli starsza wersja zapisała coś po przerwaniu, aplikacja pokazuje konflikt zamiast uznać te dane za przeniesione), a błąd uprawnień/miejsca zatrzymuje start przed utworzeniem pustej bazy.
  - **Konflikt dwóch lokalizacji:** jeśli niezależne dane istnieją jednocześnie w `%APPDATA%` i `%USERPROFILE%\TrackerMaster` (albo starszy katalog zmienił się po migracji), aplikacja nie wybiera danych po cichu — zapisuje zweryfikowane kopie obu baz w `backups/`, blokuje operacje zapisu i wyświetla ekran wyboru (same liczniki bez nazw klientów): *Użyj nowej lokalizacji*, *Przenieś i użyj starszego profilu* lub *Zamknij aplikację*. Przy przejściu na starszy profil jego ustawienia, szkice i dziennik uśpienia zastępują te z nowej lokalizacji, a zastąpione pliki trafiają do `backups/replaced-*`. Starsze kopie zapasowe są kopiowane, a ustawienia i szkice sprawdzane pod kątem odczytu przed podmianą bazy. *Użyj nowej lokalizacji* jest odrzucane, jeśli którakolwiek z baz zmieniła się po wyświetleniu ekranu, także wskutek niedokończonego przełączania. Baza sprzed przełączenia zostaje w `backups/pre-conflict-switch-*`.
- **Aktualizacja, odinstalowanie i ponowna instalacja:**
  - Ponieważ dane leżą w `%USERPROFILE%\TrackerMaster\<id>` (poza `AppData`), MSIX nie wirtualizuje ich do `LocalCache` i nie usuwa ich podczas `Remove-AppxPackage` ani aktualizacji w Microsoft Store. Po ponownej instalacji pakiet otwiera zachowaną bazę i ustawienia użytkownika.

| Zachowanie | Wariant testowy (CI, `msix-lifecycle`) | Pakiet Store |
|---|---|---|
| Czysta instalacja tworzy bazę w `%USERPROFILE%\TrackerMaster\<id>` (poza `AppData`/`LocalCache`) | **sprawdzone w CI** (`pl.tracker.personal.testonly`) | BLOCKED (wymaga instalacji ze Store; agenci nie uruchamiają produkcji) |
| Aktualizacja zachowuje dane i ustawienia | **sprawdzone w CI** (0.1.0.0 → 0.1.0.1, `Add-AppxPackage`) | BLOCKED (R03, aktualizacja przez Store) |
| Odinstalowanie zachowuje bazę i ustawienia | **sprawdzone w CI** | BLOCKED (R02) |
| Ponowna instalacja otwiera zachowane dane | **sprawdzone w CI** | BLOCKED (R02) |
| Migracja spakowanego MSIX ze starszego `%APPDATA%` (z zachowaniem kopii źródłowej) | **sprawdzone w CI** (`Test-TestMsixLifecycle.ps1`) | BLOCKED (odbiorczy test po certyfikacji) |
| Brak `unvirtualizedResources` i wykluczeń wirtualizacji | **sprawdzone w CI** (manifest i pakiet) | **sprawdzone statycznie w CI** (manifest i rozpakowany pakiet Store) |
| Brak dostępu do profilu produkcyjnego w CI | — | **sprawdzone w CI** (foldery w `TrackerMaster` i `AppData` nie powstają, pakiet nie jest instalowany) |

Pakiet Store jest tym samym szablonem i tym samym skryptem co wariant testowy. Różni się tożsamością i nazwami, więc wynik testowego cyklu życia jest silną przesłanką, ale **nie dowodem** certyfikacji i działania ze Store.

### Kopia przed aktualizacją, pierwszą instalacją lub odinstalowaniem

1. W aplikacji: **Dane i ustawienia → Kopia zapasowa → Utwórz kopię**. Kopia trafia do `%USERPROFILE%\TrackerMaster\pl.tracker.personal\backups` i jest od razu weryfikowana.
2. Skopiuj tę kopię **poza** folder aplikacji, np. na dysk zewnętrzny lub zaszyfrowany nośnik. Kopia zawiera dane klientów i nie jest szyfrowana: przechowuj ją bezpiecznie.
3. Dla pełnej kopii zamknij aplikację (także z zasobnika) i skopiuj cały folder `%USERPROFILE%\TrackerMaster\pl.tracker.personal`.
4. Przywracanie: **Kopia zapasowa → Przywróć kopię** (ścieżka do pliku kopii). Aplikacja pokazuje podgląd i przed nadpisaniem zapisuje kopię bieżących danych.

## Ryzyka i ograniczenia przed ponownym zgłoszeniem

- **Ponowna certyfikacja Microsoft Store:** usunięcie `unvirtualizedResources` eliminuje znaną przyczynę odrzucenia w punkcie **10.6.3 Capabilities** raportu `1e341050-8bbd-450e-a74a-f956a6b9c378`, ale ostateczną akceptację nadal potwierdza dopiero zespół certyfikujący Microsoft Store (Partner Center wymaga zalogowania właściciela; pozostałe szczegóły raportu sprzed zalogowania mogą zawierać dodatkowe uwagi po pierwszym przeglądzie).
- **Numer wersji w Partner Center:** repozytorium ma wersję `0.1.0` (`0.1.0.0`). Jeżeli Partner Center blokuje ponowne wysłanie numeru `0.1.0.0` po odrzuconym zgłoszeniu, konieczny będzie osobny PR podnoszący wersję do `0.1.1` (`0.1.1.0`).
- **Paczka z tożsamością Store na PR** (review #99 N1). Każdy PR tymczasowo pakuje i kasuje niepodpisaną paczkę Store bez artefaktu.
- **Wspólny profil z niepakowanym buildem produkcyjnym:** niepakowana i spakowana wersja produkcyjna współdzielą `%USERPROFILE%\TrackerMaster\pl.tracker.personal`. Zrób kopię przed pierwszym uruchomieniem i nie uruchamiaj obu naraz.
- **Windows 10:** poza zakresem (`MinVersion 10.0.22000.0`).

## Czego ten etap nie potwierdza (BLOCKED bez Partner Center, podpisu i Windows 11)

- zgodność tożsamości i nazwy z rezerwacją;
- zatwierdzenie restricted capabilities;
- certyfikacja i podpis Store;
- Private audience i próba obcego konta (R01);
- instalacja ze Store, WebView2, skrót globalny, DPI i Smart App Control na Windows 11;
- aktualizacja przez Store (R03);
- trwałość danych po odinstalowaniu i ponownej instalacji prawdziwego pakietu Store (R02);
- start przy logowaniu.

Wariant produkcyjny nigdy nie jest uruchamiany w CI.

Źródła Microsoft:
- https://learn.microsoft.com/en-us/windows/apps/publish/store-readiness-checklist
- https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/create-app-submission
- https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/visibility-options
- https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/manage-submission-options
- https://learn.microsoft.com/en-us/windows/apps/package-and-deploy/app-capability-declarations
- https://learn.microsoft.com/en-us/windows/apps/publish/publish-your-app/msix/app-package-requirements
- https://learn.microsoft.com/en-us/windows/msix/desktop/flexible-virtualization
