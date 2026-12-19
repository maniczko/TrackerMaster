# Wstępny przebieg Windows 11 w Windows Sandbox

**Cel:** sprawdzić na prawdziwym pulpicie Windows 11 te części odbioru, które CI zalicza tylko „częściowo” (§2a macierzy), zanim powstanie podpisany pakiet Store. Pozwala wcześnie wyłapać błędy interfejsu, zasobnika, skrótu, eksportu i stosu premium UI.

**Granica:** to jest **przebieg wstępny**. Działa na niepodpisanym buildzie testowym w jednorazowej piaskownicy, bez Smart App Control, na koncie administratora piaskownicy. **Żaden wynik z tego przebiegu nie jest PASS dla DEV-15 ani QA-01.** Odbiór formalny to nadal [§7 i §9 macierzy](QA-MVP-ACCEPTANCE-MATRIX.md) na podpisanym pakiecie. W wynikach wpisuj `WSTĘPNY-OK`, `WSTĘPNY-BŁĄD` albo `NIE DA SIĘ W SANDBOXIE`.

**Bezpieczeństwo:** host nie jest zmieniany. Skrypt nie dotyka żadnych zabezpieczeń i niczego nie instaluje na komputerze. Niepodpisany build uruchamia się wyłącznie w piaskownicy, która znika po zamknięciu. Build ma osobny profil `pl.tracker.personal.testonly` (dowód: krok CI „Check isolated test data location”, którego skrypt wymaga). Tylko dane fikcyjne z §7.3 macierzy.

## 1. Przygotowanie

Wymagania: włączony Windows Sandbox, zalogowany GitHub CLI (`gh auth status`), zielony przebieg „Windows test build” dla wybranego commitu z ostatnich 7 dni (tyle CI trzyma artefakty).

```powershell
./packaging/sandbox/New-TrackerMasterSandbox.ps1 -Ref main -DryRun
./packaging/sandbox/New-TrackerMasterSandbox.ps1 -Ref main -IncludeMsix
```

Dla stosu premium UI podaj gałąź, np. `-Ref feat/ui-premium-win11-window-20261206`.

**Która wersja ścieżek:** kroki S1, S14 i M1–M4 dotyczą buildów zawierających PR #140 (commit `9b8fbc8`). Sprawdź to przed przebiegiem: `gh api repos/maniczko/TrackerMaster/compare/9b8fbc8...<sha> --jq .behind_by` musi zwrócić `0`. Gałęzie premium UI #117–#130 są starsze: dla nich dane leżą w `%APPDATA%\pl.tracker.personal.testonly` (tej ścieżki użyj w S1 i S14), a M1–M4 oznacz `NIE WYKONANO`.

Skrypt:

- wybiera przebieg CI, w którym cały workflow i krok izolacji profilu zakończyły się sukcesem;
- pobiera `tracker-master.exe` (i z `-IncludeMsix` parę testowych MSIX) do `C:\TM-Sandbox\<sha>`;
- zapisuje `results\build-info.txt` (commit, przebieg CI, SHA-256) i `results\wyniki.md` (szablon);
- tworzy plik `.wsb`: bez sieci, build tylko do odczytu w `C:\TM\app`, wyniki w `C:\TM\results` (jedyny zapisywalny folder wspólny z hostem).

Uruchom plik `.wsb`. Po zalogowaniu piaskownica ustawia strefę `Europe/Warsaw` i startuje aplikację z lokalnej kopii. Zrzuty ekranu i pliki CSV zapisuj do `C:\TM\results`, bo wszystko inne zniknie po zamknięciu piaskownicy.

## 2. Lista kontrolna

Pełne kroki i oczekiwane wyniki są w §3 macierzy; tu tylko skrót i to, co jest specyficzne dla piaskownicy. Kolejność jest dobrana tak, żeby kroki destrukcyjne były na końcu.

| Krok | Ref. | Działanie | Oczekiwane | Uwagi dla Sandboxa |
|---|---|---|---|---|
| S1 | §7.2 | Pierwsze uruchomienie | Baner „Wersja testowa.”; dane w `%USERPROFILE%\TrackerMaster\pl.tracker.personal.testonly`; **nie** powstają: `%USERPROFILE%\TrackerMaster\pl.tracker.personal`, `%APPDATA%\pl.tracker.personal.testonly`, `%APPDATA%\pl.tracker.personal` | Zapisz wynik `winver` i `Get-ChildItem "$env:USERPROFILE\TrackerMaster", $env:APPDATA` |
| S2 | T16 | Cały przebieg odbywa się bez sieci | Żadna czynność nie wymaga sieci | Sieć jest wyłączona w `.wsb` |
| S3 | T07 | Utwórz K-A „Test Alfa”, K-B „Test Beta”, projekty „Wspólny”, zadania A1, A2, B1; zamknij przez „Zakończ aplikację” i uruchom `C:\TM\run\tracker-master.exe` | ID i relacje trwałe | |
| S4 | T01, T02 | Start A1 ≥ 5 s, Stop; Start A1 → przełącz na A2 | Jeden wpis na pomiar, wspólna granica, jeden aktywny timer | |
| S5 | T03 | Ustaw skrót; otwórz Notatnik na pierwszym planie i użyj skrótu | Skrót działa poza aplikacją; stan widoczny w aplikacji | Okno piaskownicy musi mieć fokus |
| S6 | T04, T21 | Przy aktywnym A1 kliknij X; przywróć z ikony w zasobniku („Otwórz TrackerMaster”); „Otwórz mini timer”; „Zakończ aplikację” → Anuluj, potem Stop i zakończ | Pomiar trwa po X; po Anuluj timer działa; brak zawieszenia | |
| S7 | T17 | Uruchom `tracker-master.exe` drugi raz przy otwartej aplikacji | Wraca istniejące okno, brak drugiego procesu i timera | Sprawdź w Menedżerze zadań |
| S8 | T10, T11 | „Dodaj czas ręcznie”: wpis nakładający się i stykający; korekta wpisu | Nakładanie odrzucone, stykanie przyjęte, jedna rewizja na korektę | |
| S9 | T12, T19, T24 | Raport K-A, K-B, wszyscy; „Strefa raportowania”: zmiana → Anuluj, potem Zastosuj; restart | Sumy zgodne z §3; Anuluj nic nie zmienia | |
| S10 | T13, T22, T25 | Podgląd eksportu K-A; „Potwierdź i pobierz CSV” do `C:\TM\results`; plik otwórz **na hoście** w polskim Excelu | 12 kolumn, BOM, `;`, apostrof przed `=`/`+`/`-`/`@`, brak K-B, zgodność z podglądem | Excela nie ma w piaskownicy |
| S11 | T05 | Przy aktywnym A1 zakończ proces w Menedżerze zadań; uruchom ponownie; najpierw anuluj, potem rozstrzygnij | Brak automatycznego dopisania czasu; jeden wpis po decyzji | |
| S12 | T26 | Edytuj wpis bez zapisu; zakończ proces; uruchom; „Szkice (N)”; konflikt wersji; sortowanie | Szkic zachowany, oryginał nienadpisany, sortowanie zapamiętane | |
| S13 | T14 | „Utwórz kopię” przy aktywnym timerze; Stop; „Sprawdź kopię” → „Przywróć kopię”; spróbuj przywrócić uszkodzony plik | Kopia bezpieczeństwa przed podmianą; odmowa złej kopii | Uszkodzony plik: dowolny plik tekstowy z rozszerzeniem `.sqlite3` |
| S14 | T20 (a) | Przy aktywnym A1 zakończ proces; przy zamkniętej aplikacji w PowerShell `attrib +R "$env:USERPROFILE\TrackerMaster\pl.tracker.personal.testonly\tracker.sqlite3"`; uruchom i spróbuj Stop, przełączenia i korekty; zamknij, `attrib -R …`, uruchom, rozstrzygnij raz | Czytelna odmowa albo błąd każdego zapisu bez zmiany danych; po przywróceniu jedno udane rozstrzygnięcie | Wariant (b) „pełny dysk” wymaga VHDX: `NIE DA SIĘ W SANDBOXIE`, jeśli `diskpart` nie utworzy dysku wirtualnego |
| S15 | T18 | Zmień zegar w przód i w tył, potem strefę systemową; wróć i uruchom ponownie | Brak cichego ujemnego lub zawyżonego czasu; strefa raportu bez zmian | Piaskownica może sama korygować zegar z hosta; zapisz, jeśli zmiana nie została utrzymana |
| S16 | UIQ-09 | Skalowanie 100%, 125%, 150% (Ustawienia → System → Ekran): główne okno, mini timer, dialogi, raport | Brak obciętych tekstów i poziomego przewijania | Jeśli piaskownica nie pozwala zmienić skali: `NIE DA SIĘ W SANDBOXIE` |
| S17 | Dostępność | Narrator (Ctrl+Win+Enter): licznik, Start/Stop, wyszukiwarka projektu, menu ⋯ w Historii, dialogi | Nazwy i stany ogłaszane, logiczny fokus, Esc zwraca fokus | |
| M1–M3 | PR #140 | Przeniesienie danych ze starszej lokalizacji: patrz tabela niżej | | Wykonaj po S17, przed S18 |
| S18 | R02 (wstępnie) | Tylko z `-IncludeMsix`, w PowerShell piaskownicy: `Add-AppxPackage -Path C:\TM\msix\TrackerMaster-test-x64.msix -AllowUnsigned`; uruchom z menu Start, dodaj wpis; aktualizacja `TrackerMaster-test-update-x64.msix`; odinstaluj; zainstaluj ponownie | Dane i ustawienia przetrwały aktualizację i ponowną instalację; zapisz faktyczną ścieżkę danych | Zamknij wcześniej build z `C:\TM\run`. Niepodpisany pakiet testowy nie zastępuje R01–R03 |

### Przeniesienie danych ze starszej lokalizacji (PR #140, #141, #143)

Od PR #140 dane leżą w `%USERPROFILE%\TrackerMaster\<profil>`, a starsze wersje trzymały je w `%APPDATA%\<profil>`. Kroki symulują starszy profil, kopiując dane fikcyjne z S3–S13 w PowerShell **piaskownicy**. Przed każdą zmianą plików zamknij aplikację przez „Zakończ aplikację” bez aktywnego timera. Na początek, w PowerShell piaskownicy:

```powershell
if ($env:USERNAME -ne 'WDAGUtilityAccount') { throw 'Tylko w piaskownicy' } else { $t = "$env:USERPROFILE\TrackerMaster\pl.tracker.personal.testonly"; $l = "$env:APPDATA\pl.tracker.personal.testonly"; New-Item -ItemType Directory C:\TM-tmp }
```

To jedna linia: poza piaskownicą nie ustawia `$t` ani `$l`, więc kolejne polecenia nie dotkną danych hosta.

| Krok | Działanie | Oczekiwane | Uwagi dla Sandboxa |
|---|---|---|---|
| M1 | `if (Test-Path $l) { throw 'starszy profil już istnieje' }`; `Copy-Item -Recurse $t $l`; uruchom | Ekran „Wykryto dane w dwóch lokalizacjach” z obydwoma profilami; w `$t\backups` kopie `conflict-target-…` i `conflict-legacy-…`; przed wyborem bazy i ustawienia w `$t` i `$l` są bez zmian (porównaj `Get-FileHash` przed startem i na ekranie wyboru). Wybierz „Użyj nowej lokalizacji”: dane z S3–S13 widoczne; restart: ekran nie wraca; `$l` zostaje bez zmian | Zrzut ekranu wyboru |
| M2 | `Remove-Item -Recurse $l` (kopia z M1); `Move-Item $t $l`; uruchom | Bez ekranu wyboru; dane z S3–S13 widoczne; w `$t` są `.migration-complete.v1.json` i `backups\pre-migration-….sqlite3`; `$l` zostaje (aplikacja niczego w nim nie usuwa); restart: bez ekranu | `Get-ChildItem -Force $t, $l` przed i po |
| M3 | `Copy-Item $t\tracker.sqlite3 C:\TM-tmp\before.sqlite3`; uruchom, dodaj ręcznie wpis „M3-starszy-profil”; zamknij; `Copy-Item -Force $t\tracker.sqlite3 $l\tracker.sqlite3`; `Copy-Item -Force C:\TM-tmp\before.sqlite3 $t\tracker.sqlite3`; uruchom | Ekran wyboru; starszy profil ma o jeden wpis więcej. Wybierz „Przenieś i użyj starszego profilu”: wpis „M3-starszy-profil” widoczny, pozostałe wpisy bez zmian i bez duplikatów; poprzednia baza w `$t\backups\pre-conflict-switch-…`; restart: bez ekranu | Sumy w Raporcie przed i po zapisz zrzutem |

W `$l` może po starcie pojawić się pusty plik `instance.lock`. To zamierzone: na czas sprawdzania i przenoszenia danych przy starcie nowa wersja blokuje ten plik, a jeśli trzyma go starsza wersja, nowa odmawia startu („Poprzednia wersja TrackerMaster jest nadal uruchomiona…”). Po starcie blokada jest zwalniana. Zapisz w uwagach, czy plik się pojawił.

**M4** (tylko z `-IncludeMsix`, po S18 z zainstalowanym pakietem testowym; wynik informacyjny, nie błąd). Sprawdza, czy pakiet MSIX widzi blokadę starszej wersji w prawdziwym `$l`, czy tylko w prywatnym folderze pakietu. Zamknij wszystkie procesy TrackerMaster, potem w PowerShell piaskownicy:

1. Usuń stare blokady pakietu i udawaj uruchomioną starszą wersję (okno PowerShell zostaw otwarte):

   ```powershell
   Get-ChildItem -Recurse -Force "$env:LOCALAPPDATA\Packages\*TrackerMaster*" -Filter instance.lock -ErrorAction SilentlyContinue | Remove-Item -Force
   $h = [IO.File]::Open("$l\instance.lock", 'OpenOrCreate', 'ReadWrite', 'None')
   ```

2. Uruchom aplikację z menu Start i zapisz zrzutem, co się stało. Zamknij ją, jeśli wystartowała.
3. Zwolnij blokadę i sprawdź, gdzie pakiet utworzył plik:

   ```powershell
   $h.Close()
   Get-ChildItem -Recurse -Force "$env:LOCALAPPDATA\Packages\*TrackerMaster*" -Filter instance.lock -ErrorAction SilentlyContinue | Select-Object FullName
   ```

| Wynik | Znaczenie |
|---|---|
| Komunikat „Poprzednia wersja TrackerMaster jest nadal uruchomiona…” | Pakiet widzi prawdziwą blokadę w `$l`; zabezpieczenie działa także pod MSIX |
| Aplikacja startuje normalnie, a `instance.lock` jest w `…\Packages\<pakiet>\LocalCache\Roaming\…` | Pakiet blokuje własną kopię; nie wykryje starszej wersji uruchomionej bez instalatora |
| Aplikacja startuje normalnie, a pliku nie ma w żadnym z tych miejsc | Zapisz jako niewyjaśnione i dołącz zrzut |

Zwykła aktualizacja pakietu i tak zamyka starą wersję przed instalacją nowej.

Czego M1–M3 nie sprawdzą: przerwania migracji w połowie (zanik zasilania) ani prawdziwej bazy po aktualizacji ze starszej wersji. Pokrywają to testy automatyczne w `data_migration` i `storage_safety`.

### Stos premium UI (tylko buildy z gałęzi #117–#130)

| Krok | Działanie | Oczekiwane | Uwagi dla Sandboxa |
|---|---|---|---|
| P1 | Pierwsze uruchomienie na pustej bazie (świeża piaskownica) | Ekran „Witaj w TrackerMaster”; żaden przykładowy klient, projekt ani wpis nie powstaje | Wykonaj przed S3 |
| P2 | Ustawienia → motyw: Jasny, Ciemny, Systemowy; restart | Motyw zapamiętany; pasek tytułu zgodny z wybranym motywem | |
| P3 | Tło Mica w głównym oknie | Półprzezroczysty pasek boczny, reszta nieprzezroczysta | Efekty przezroczystości mogą być wyłączone w sesji piaskownicy: wtedy zapisz `NIE DA SIĘ W SANDBOXIE`, nie błąd |
| P4 | Historia: dwa identyczne wpisy obok siebie; rozwiń grupę; zmień opis w wierszu (Enter zapisuje, Esc anuluje) | Suma grupy = suma wierszy; zmienia się tylko opis, czas bez zmian | |
| P5 | Raporty: udziały projektów; przełącznik okresu | Procenty sumują się do 100,0% | |
| P6 | Ustawienia Windows → Ułatwienia dostępu → Efekty wizualne → Animacje wyłączone | Brak animacji w aplikacji | |
| P7 | Kontrast (Ułatwienia dostępu → Motywy kontrastu) | Wybrany motyw aplikacji ma widoczną ramkę; tekst czytelny | |

## 3. Zapis wyników

Wyniki wpisuj w `C:\TM\results\wyniki.md` (szablon z [packaging/sandbox/wyniki-szablon.md](../packaging/sandbox/wyniki-szablon.md)), dowody jako pliki obok niego. Folder `results` zostaje na hoście po zamknięciu piaskownicy. Błąd zgłoś jako issue z krokiem, oczekiwanym i faktycznym wynikiem, commitem z `build-info.txt` i zrzutem. Pozycje `WSTĘPNY-OK` wolno zapisać w Notion tylko jako „przebieg wstępny w Sandbox”, nigdy jako PASS.

## 4. Czego Sandbox nie sprawdzi

Te pozycje zostają w §7 macierzy na podpisanym pakiecie i fizycznym Windows 11:

- **T06, T23:** prawdziwy sen i wybudzenie komputera (piaskownica nie przechodzi w uśpienie samodzielnie).
- **T15:** drugie konto standardowe (piaskownica ma jedno konto administratora).
- **R01, R03:** instalacja ze Store, podpis i uruchomienie przy aktywnym Smart App Control.
- **R02:** pełna wersja na podpisanym pakiecie docelowym.
- **Konto standardowe:** cały przebieg w piaskownicy działa z uprawnieniami administratora.
