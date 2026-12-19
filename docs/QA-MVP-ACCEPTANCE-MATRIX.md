# TECH-06 — Macierz testów i odbioru MVP TrackerMaster

**Data opracowania:** 2026-11-17; **aktualizacja:** 2026-12-01 — stan wydania po scaleniu #101 i #102, zakres zamrożony przez właściciela 30.11.2026 (poprzednio 2026-11-30 i 2026-11-23)  
**Źródła:** Notion „Backlog — Personal Time Tracker”: PTT-01–PTT-41, PTT-61, TECH-06, TECH-12, DEV-15, QA-01 oraz decyzje D1–D13. GitHub `main` `f085a08de9c7956e5046a620a069bdacc9045502` (po #79, #99, #101 i #102; wcześniej w tym wydaniu: #78, #80, #81, #87, #86, #85, #83). Bazowy stan §2a: `9de9f4c8209dbc1f0b0c23d3b3d6467c57b91b3a`.  
**Status dokumentu:** PLAN QA z finalnymi D11/D12, uzupełniony o:
- dowody automatyczne z CI (§2a, §2b — funkcje wydania);
- runbook wydania i odbioru produkcyjnego dla właściciela (§9);
- otwarte ryzyka (§10) i zakres poza wydaniem (§11).

Statusy z CI dotyczą **runnera Windows Server w GitHub Actions** i **niepodpisanego buildu testowego**; nie są odbiorem na Windows 11 x64. Wersja produkcyjna nie była uruchamiana ani instalowana przez CI ani agentów. Dokument nie jest protokołem odbioru DEV-15/QA-01.  
**Dowód CI (stan wydania):** workflow „Windows test build”, push na `main` `f085a08`, run [46673714445](https://github.com/maniczko/TrackerMaster/actions/runs/46673714445) — SUCCESS, wszystkie trzy joby (2026-12-01, 14:59–15:15 UTC):
- `build` (job 142735655911): `cargo test` 214/214, `node --test` 234 + 13 + 16 = 263/263;
- `windows-application` (job 142743079335): 42 linii `PASS:`;
- `msix-lifecycle` (job 142743079373).

**Dowód CI (bazowy dla §2a):** run [45162324375](https://github.com/maniczko/TrackerMaster/actions/runs/45162324375) na `9de9f4c8` — SUCCESS:
- `build` (job 137650570684: `cargo test` 137/137, node 95 + 13 + 16 = 124/124);
- `windows-application` (job 137655018638);
- `msix-lifecycle` (job 137655018632).

Kontrakty z filtrem ścieżek, ostatnie zielone na `main`: TECH-10 run [45035415760](https://github.com/maniczko/TrackerMaster/actions/runs/45035415760) (`7916ff9`), TECH-09 run [44255043975](https://github.com/maniczko/TrackerMaster/actions/runs/44255043975) (`2235b9a`).  
**Kryterium pokrycia:** 30 wymaganych w backlogu pozycji oznaczonych *MVP + Must* (PTT-05 i PTT-21 mają priorytet Should, więc nie są bramką Must). „Must” to priorytet wpisu, nie dowód zatwierdzonej akceptacji każdej karty PTT — właściwość Akceptacja wymaga odrębnego rozstrzygnięcia. Decyzje biznesowe D11/D12 są finalnie zatwierdzone od 17.11.2026; wykonanie DEV i QA to osobne bramki.

## 1. Środowisko, dane i zasady

- **System odbiorowy:** czysty Windows 11 x64, zwykłe konto użytkownika, ochrony Windows aktywne (w tym aktualne ustawienia Smart App Control / Code Integrity), instalacja z docelowego pakietu. Nie wyłączać ochrony w celu zaliczenia testów.
- **Aktualna decyzja dystrybucyjna D11 (17.11.2026):** *Microsoft Store, MSIX, Private audience, Free, pierwszy odbiorca = jedyne osobiste MSA właściciela*. Wcześniejsze instrukcje o NSIS należy traktować jako historyczne, a nie aktualną bramkę wydania. Konto Partner Center, paczka i prywatna grupa muszą zostać rzeczywiście skonfigurowane i niezależnie zweryfikowane; samo spisanie decyzji nie jest PASS.
- **Dane wyłącznie syntetyczne:** klient **K-A „Test Alfa”**, klient **K-B „Test Beta”**; każdy ma projekt **„Wspólny”** z odrębnymi ID oraz zadania **A1, A2, B1**. Dodatkowo wpisy datowane na **2026-03-29** i **2026-10-25** dla przejść DST w `Europe/Warsaw`. Nie używać danych realnych klientów ani produkcyjnych kont.
- **Uruchomienie:** zalogować konto standardowe, odłączyć internet w zadanych scenariuszach; zapisać architekturę, build Windows, commit, wersję aplikacji/pakietu, `user_version` SQLite, strefę IANA, hash pakietu, stan kontroli aplikacji i ścieżkę danych (bez pełnych danych konta).
- **Bezpieczeństwo testów awaryjnych:** używać tylko izolowanego profilu/VM i kopii fikcyjnej bazy. Symulować brak miejsca, przerwanie procesu, niezgodną kopię i zmianę zegara **wyłącznie** w piaskownicy. Nie niszczyć bieżących danych ani nie instalować niepodpisanej wersji przez wyłączanie zabezpieczeń.
- **Wynik testu:** `PASS`, `FAIL`, `BLOCKED`, `NOT RUN`. `PASS` wymaga **wykonanego** scenariusza i dowodu. Testu bez docelowego sprzętu/pakietu nie oznaczać PASS; brak Must jest BLOCKED dla bramki QA-01.

## 2. Macierz: wymagania Must MVP → scenariusze

| Wymaganie | Priorytet / wersja | Testy akceptacyjne | Dowód CI (szczegóły w §2a) | Status |
|---|---|---|---|---|
| PTT-01 Uruchomienie timera | Must / MVP | T01, T02, T16 | #40, #45, #56; E2E `initial`, `hotkey-restart` | częściowo (CI) — reszta na W11 |
| PTT-02 Zatrzymanie timera | Must / MVP | T01, T02, T20 | #40, #45, #56, #58; E2E `initial`, `write-failure` | PASS (CI, Windows Server runner) |
| PTT-03 Przełączenie na inne zadanie | Must / MVP | T02 | #45, #56; E2E `verifyShortcutAfterRestart`, `verifyWriteFailure` | PASS (CI, Windows Server runner) |
| PTT-04 Globalny skrót start/stop | Must / MVP | T03 | #37, #40; E2E `verifyMiniTimer`, `verifyShortcutAfterRestart` | PASS (CI, Windows Server runner) |
| PTT-06 Konfiguracja/konflikt skrótu | Must / MVP | T03 | #37, #40; E2E `verifyOccupiedShortcut` | PASS (CI, Windows Server runner) |
| PTT-07 Praca w tle i tray | Must / MVP | T04, T21 | #35, #40, #46; E2E `verifySecondLaunch`, MSIX reaktywacja | częściowo (CI) — reszta na W11 |
| PTT-08 Widoczny stan i kontekst pomiaru | Must / MVP | T01, T04 | #40, #57; E2E `initial` | częściowo (CI) — reszta na W11 |
| PTT-09 Odzyskiwanie po awarii | Must / MVP | T05, T26 | #31, #45, #56, #58; E2E `interrupt` → `recover`, `write-failure-reopen` | częściowo (CI) — reszta na W11 |
| PTT-10 Uśpienie komputera | Must / MVP | T06, T23 | #26, #29, #50 (tylko symulacja) | NOT RUN (rzeczywisty sen); logika: CI |
| PTT-11 Lokalni klienci | Must / MVP | T07, T16 | #40; E2E `initial` | częściowo (CI) — reszta na W11 |
| PTT-12 Projekty przypisane do klienta | Must / MVP | T07 | #40; E2E `initial`; Rust `project_target_checks_parent_task_and_billing` | PASS (CI, Windows Server runner) |
| PTT-13 Zadania w projekcie | Must / MVP | T07 | #40; E2E `initial`; Rust `preserves_ids_history_references_and_enforces_project_consistency` | PASS (CI, Windows Server runner) |
| PTT-14 Archiwizacja z historią | Must / MVP | T08, T09 | #40; E2E `initial` (archiwum/przywrócenie); Rust `archive_preserves_history…` | PASS (CI, Windows Server runner) |
| PTT-16 Historia pomiarów | Must / MVP | T09 | #40, #53; E2E wszystkie fazy | PASS (CI, Windows Server runner) |
| PTT-17 Ręczny wpis czasu | Must / MVP | T10 | Rust `manual_entries_reject_overlaps…`; node `localDateTime.test.ts` | częściowo (CI) — reszta na W11 |
| PTT-18 Korekta i historia zmian | Must / MVP | T11, T26 | #31, #56, #58; E2E `verifyDraft`, `verifyDraftAfterWriteFailure` | PASS (CI, Windows Server runner) |
| PTT-19 Nakładanie się przedziałów | Must / MVP | T10, T11 | #58; Rust `corrections_keep_history_reject_conflicts…` | częściowo (CI) — reszta na W11 |
| PTT-20 Raport czasu klienta | Must / MVP | T12, T19, T24, T25 | #36, #44; E2E `initial`/`interrupt`; node `report*.test.ts` | częściowo (CI) — reszta na W11 |
| PTT-22 CSV jednego klienta | Must / MVP | T13, T22, T25 | #22, #44; E2E pobranie CSV, `verifyDuplicateClientChoices` | częściowo (CI) — reszta na W11 |
| PTT-23 Podgląd przed CSV | Must / MVP | T13, T25 | #34, #44; E2E podgląd CSV | częściowo (CI) — reszta na W11 |
| PTT-25 Kopia i odtworzenie | Must / MVP | T14 | #45; E2E `verifyRestoreRetry`; Rust `storage_safety::tests::*` | PASS (CI, Windows Server runner) |
| PTT-26 Ochrona danych/poświadczeń | Must / MVP | T15, R01, R02 | #55; `windows-file-protection.ps1` (oba tryby); R01 BLOCKED, R02 częściowo (testowy MSIX) | BLOCKED (R01: brak Store/podpisu); T15 PASS w CI |
| PTT-32 Pełne offline | Must / MVP | T16 | brak testu z odłączoną siecią | częściowo (CI) — reszta na W11 |
| PTT-33 Pojedyncza instancja | Must / MVP | T17 | #40, #55; E2E `verifySecondLaunch`; drugie konto w DEV-14 | PASS (CI, Windows Server runner) |
| PTT-34 Zmiana zegara/strefy | Must / MVP | T18, T24 | #29, #44 (symulacja, testy jednostkowe) | częściowo (CI) — reszta na W11 |
| PTT-35 Północ/granice raportu | Must / MVP | T19, T24, T25 | #16, #44, #53; node `reportTime`/`reportDay`; TECH-09 | częściowo (CI) — reszta na W11 |
| PTT-36 Błąd zapisu/brak miejsca | Must / MVP | T20, T26 | #45, #56, #58; E2E `verifyWriteFailure`; Rust `sqlite_full…`, `read_only…` | PASS (CI, Windows Server runner) |
| PTT-37 Jawne zakończenie podczas pomiaru | Must / MVP | T21 | #35, #40; Rust `exit_dialog_has_explicit_choices_and_safe_default` | częściowo (CI) — reszta na W11 |
| PTT-38 Dokładność/format eksportu | Must / MVP | T13, T19, T25 | #18, #44; E2E plik CSV; node `reportCsv.test.ts`; TECH-10 | częściowo (CI) — reszta na W11 |
| PTT-39 Bezpieczny tekst w eksporcie | Must / MVP | T22 | node `reportCsv.test.ts` (formuły); TECH-10 | częściowo (CI) — reszta na W11 |

Status wymagania = najsłabszy status jego scenariuszy T i R (wg §2a). `PASS (CI, Windows Server runner)` oznacza wykonanie w CI na niepodpisanym buildzie testowym, nie odbiór na Windows 11 x64.

**Wynik macierzy:** 30/30 pól Must MVP ma przypisany przynajmniej jeden scenariusz. To tylko pokrycie planem, NIE pokrycie wykonaniem. T01–T26 mają instrukcję poniżej, w tym T23–T26 weryfikujące skonsolidowane D11/D12. R01–R03 to dodatkowe bramki D11; nie utożsamiać ich z nowymi identyfikatorami PTT.

## 2a. Status wykonania T01–T26 i R01–R03 (dowody CI, stan na `9de9f4c8`)

Run „Windows test build” na `main`: [45162324375](https://github.com/maniczko/TrackerMaster/actions/runs/45162324375). Skróty dowodów:
- **E2E:** `tests/windows-application.mjs` w jobie `windows-application`. W nawiasie podana jest faza `runWindow` lub funkcja `verify*`; cudzysłów to linia `PASS:` z logu.
- **DEV-14:** `tests/windows-file-protection.ps1`.
- **MSIX:** `packaging/msix/Test-TestMsixLifecycle.ps1` (job `msix-lifecycle`).
- **Rust:** `cargo test` w jobie `build`. **node:** pliki `tests/*.test.*` z workflow.

Zasady oceny:
- **`PASS (CI, Windows Server runner)`** — główny przebieg scenariusza wykonało E2E na rzeczywistej aplikacji, a każdy oczekiwany wynik z §3 jest asertowany w CI (E2E, Rust lub node).
- **„częściowo (CI) — reszta na W11”** — wykonano tylko część. Brakujące elementy opisuje kolumna „Brak / do W11”.
- **`NOT RUN` / `BLOCKED`** — scenariusz wymaga rzeczywistego sprzętu, podpisanego pakietu lub Store.

Żaden status nie zastępuje odbioru na Windows 11 x64 (§7).

| Test | Dowód CI (PR → test/krok) | Status | Brak / do W11 |
|---|---|---|---|
| T01 | #40, #57: E2E fazy `initial` (Start, ≥5 s, Stop, wpis w Historii) i `interrupt` (ta sama historia po restarcie procesu); końcowe „PASS: two clients, project timers, History…” | PASS (CI, Windows Server runner) | — |
| T02 | #45, #56, #58: E2E `verifyShortcutAfterRestart` (koniec poprzedniego = początek nowego, bez duplikatów), `verifyMiniTimer` „repeated key-downs … started exactly one timer”, `verifyWriteFailure` „T20 Switch failing after the previous entry was closed rolled back completely”; Rust `switching_timer_closes_old_entry_and_starts_new_one`, `repeated_start_does_not_split_active_entry`, `invalid_switch_rolls_back_the_old_timer`, `database_failure_during_switch_rolls_back_and_retry_succeeds` | PASS (CI, Windows Server runner) | — |
| T03 | #37, #40: E2E `verifyOccupiedShortcut` „an actual shortcut conflict preserved the working old shortcut…” (inny proces zajmuje skrót, `tests/windows-occupy-hotkey.ps1`), `verifyMiniTimer` (skrót przy fokusie innego okna, `tests/windows-hotkey.ps1`), `verifyShortcutAfterRestart` (skrót po restarcie); Rust `failed_shortcut_conflict_or_save_keeps_the_old_registration`, `global_shortcut_refuses_archived_targets_and_unsupported_schema` | PASS (CI, Windows Server runner) | PTT-05 (USB, Should) poza bramką |
| T04 | #40, #46: E2E `verifySecondLaunch` „X hid the original window, second launch restored it, and active entry #3 was unchanged”; MSIX 4× „close hid the packaged window and reactivation restored the original process and window” | częściowo (CI) — reszta na W11 | otwarcie z ikony w zasobniku i widget na fizycznym pulpicie |
| T05 | #45, #49, #50: E2E `interrupt` (zabicie procesu przy aktywnym wpisie; „retained open entry #3 without assigning a duration”) → `recover` (odrzucenie końca przed startem, ręczne zakończenie) → `verify-recovery` („history showed the manually recovered entry”); Rust `recovery_requires_valid_explicit_end_and_marks_the_entry`, `recovered_timer_is_not_falsely_closed` | częściowo (CI) — reszta na W11 | krok „anuluj rozstrzygnięcie” w GUI; wymuszone zakończenie na W11 |
| T06 | #26, #29, #50: tylko symulacja — Rust `power_events::tests::notifications_record_suspend_and_resume_without_duplicate_periods`, `sleep_detection_preserves_entry_for_manual_recovery`; node `sleepPeriods.test.mjs`, `sleepTime.test.ts`; #62 (D4 krótkie uśpienie, schemat v14): Rust `sleep_periods::tests::observed_sleep_under_five_minutes_is_auto_included_and_five_minutes_or_unfinished_asks`, `power_events::tests::short_observed_sleep_is_counted_without_a_question_and_five_minutes_asks`, E2E faza `short-sleep` | NOT RUN | rzeczywisty suspend/resume Windows 11 (sprzęt/VM z S3/Modern Standby), także krótki sen < 5 min |
| T07 | #40: E2E `initial` (dwie hierarchie K-A/K-B przez GUI, restart w kolejnych fazach); Rust `project_target_checks_parent_task_and_billing`, `preserves_ids_history_references_and_enforces_project_consistency`, `renaming_keeps_relationships_and_history_and_rejects_stale_updates` | PASS (CI, Windows Server runner) | — |
| T08 | #40: E2E `initial` (archiwizacja i przywrócenie projektu i klienta z zachowaniem historii obu klientów); Rust `archive_preserves_history_and_prevents_new_timer_until_restored`, `client_archival_requires_archived_projects_and_restores_independently`, `task_archive_preserves_history_blocks_timer_and_restores_only_after_project` | PASS (CI, Windows Server runner) | — |
| T09 | #40, #53: E2E Historia we wszystkich fazach po restartach; `verifyEntryMenu` „History entry menu opens from the keyboard and by click…”; Rust `archive_preserves_history…`; node `historyFormat.test.ts`, `reportDay.test.ts` | PASS (CI, Windows Server runner) | — |
| T10 | Rust `manual_entries_reject_overlaps_and_allow_touching_boundaries`, `manual_entry_cannot_overlap_a_running_timer_or_use_an_archived_project`; node `localDateTime.test.ts` „rejects nonexistent and repeated local times on daylight saving changes” | częściowo (CI) — reszta na W11 | formularz „Dodaj czas ręcznie” w GUI |
| T11 | #31, #56, #58: E2E `verifyDraft` „validation and SQLite failures preserved the edit; retry saved exactly one revision”, `verifyWriteFailure` „T20 correction with an unwritable database…”; Rust `corrections_keep_history_reject_conflicts_and_roll_back_together`, `correcting_only_the_end_keeps_a_millisecond_start_shared_with_the_previous_entry` | PASS (CI, Windows Server runner) | — |
| T12 | #44: E2E `initial`/`interrupt` „report matched the selected client”, raport Detailed bez obcego wpisu; node `reportClientFilter.test.ts`, `reportTime.test.ts`; Rust `reports_include_full_history_but_exclude_deleted_entries`, `reports_withhold_active_projection_after_sleep_or_restart` | PASS (CI, Windows Server runner) | — |
| T13 | #3, #22, #44: E2E pobranie CSV („First window: downloaded CSV matched Report Details”: BOM, 1 wiersz klienta, sekundy = Detailed), `verifyDuplicateClientChoices` „identical client names are distinguishable and each CSV preview contains only its own entries”; node `reportCsv.test.ts`; TECH-10 | częściowo (CI) — reszta na W11 | otwarcie w polskim Excelu |
| T14 | #45: E2E `verifyRestoreRetry` „real restore failure kept the preview and data; retry created a safety backup and succeeded”; Rust `storage_safety::tests::restore_rejects_corrupt_or_newer_files_and_active_destination`, `backup_is_consistent_and_preserves_active_and_completed_entries`, `failed_backup_restore_can_be_retried_with_the_same_preview` | PASS (CI, Windows Server runner) | — |
| T15 | #55: DEV-14 `-Mode Unpackaged` „private ACLs, nothing in shared locations, no user data in diagnostics, second account isolated” (drugie konto standardowe: odmowa 34/34 elementów, własna pusta baza) i `-Mode Packaged`; build „Reject tracked SQLite data files” | PASS (CI, Windows Server runner) | — (podpisany pakiet: R01–R03); kopie nieszyfrowane — ryzyko odnotowane |
| T16 | E2E przechodzi pełny cykl (CRUD, Start/Switch/Stop, Historia, raport, CSV, restarty) bez usług sieciowych, ale z dostępem do sieci | częściowo (CI) — reszta na W11 | cały scenariusz przy odłączonej sieci |
| T17 | #40, #55: E2E `verifySecondLaunch` (druga kopia kończy się kodem 0 i przywraca okno, wpis bez zmian); DEV-14 drugie konto z osobną bazą; Rust `instance_guard_rejects_second_open_and_releases_on_drop` | PASS (CI, Windows Server runner) | — |
| T18 | tylko symulacja: Rust `clock_discrepancy_preserves_entry_for_manual_recovery`, `power_events::tests::clock_change_does_not_invent_a_resume_time`; node `reportTime.test.ts` „handles a clock rollback crossing midnight twice” | częściowo (CI) — reszta na W11 | zmiana zegara i strefy Windows w VM |
| T19 | #16, #44, #53: node `reportTime.test.ts` (23/25-godzinne dni DST, ułamkowa granica północy), `reportDay.test.ts` (wpis przez dwie północe), `reportCsv.test.ts` „exports the same contribution as the report…”; TECH-09 | częściowo (CI) — reszta na W11 | porównanie raportu miesięcznego i podglądu CSV w GUI |
| T20 | #45, #56, #58: E2E `verifyWriteFailure` w działającej aplikacji. „Niezapisywalna baza” to tam blokada zapisu SQLite: druga połączona sesja trzyma `BEGIN IMMEDIATE`, więc zapis aplikacji dostaje `SQLITE_BUSY`. Do tego wyzwalacze `RAISE(FAIL)` dla przełączenia po zamknięciu poprzedniego wpisu. Linie: „T20 Stop with an unwritable database…”, „T20 Switch with an unwritable database…”, „T20 Switch failing after the previous entry was closed rolled back completely”, „T20 retry after restoring writes saved one switch and one stop … without duplicates”, „PTT-36 write failures in the running app kept the timer and data intact…”. Baza tylko do odczytu i brak miejsca: wyłącznie testy Rust `read_only_database_keeps_timer_open_and_allows_stop_after_reopen` i `sqlite_full_during_switch_rolls_back_and_retry_keeps_boundary` | PASS (CI, Windows Server runner) | prawdziwy nośnik tylko do odczytu i pełny dysk w GUI (§7.4 krok 15) |
| T21 | #35, #40: Rust `exit_dialog_has_explicit_choices_and_safe_default` (rzeczywisty MessageBox na runnerze), `quit_dialog::tests::*`, `exit_stops_only_the_confirmed_timer_and_preserves_failed_writes`, `tray_exit_hands_unverifiable_timer_to_recovery_without_stopping_it` | częściowo (CI) — reszta na W11 | „Zakończ aplikację” z menu zasobnika na fizycznym pulpicie |
| T22 | node `reportCsv.test.ts` „escapes formula-like text without mutating original data”; TECH-10 | częściowo (CI) — reszta na W11 | otwarcie w arkuszu (Excel) |
| T23 | #29, #50: tylko symulacja — Rust `multiple_sleep_periods_remain_pending_until_individually_decided_and_match_csv`, `stopping_after_verified_sleep_preserves_individual_pending_decision`; node `sleepTime.test.ts` „D4: one hour work and two hours pending…”; #62: Rust `short_sleeps_count_once_without_a_question_and_a_five_minute_sleep_still_asks` (wiele krótkich uśpień, sumy raport/CSV), node `sleepTime.test.ts` „D4 short sleep…” | NOT RUN | rzeczywisty suspend/resume Windows 11, baner i decyzje w GUI |
| T24 | #36, #44: node `reportPresets.test.ts`, `reportFilterStorage.test.ts`, `reportTime.test.ts` „changing the report zone changes day allocation without changing total duration”; Rust `timezone_migration_preserves_history_and_uses_optimistic_updates`, `ui_preferences::tests::report_filter_migrates_once_and_keeps_the_last_valid_range` | częściowo (CI) — reszta na W11 | dialog strefy (Anuluj/Zastosuj) i błąd zapisu ustawienia w GUI |
| T25 | #18, #44: E2E plik CSV (BOM, wiersze); node `reportCsv.test.ts`; TECH-10 (rzeczywisty plik UTF-8 na Windows) | częściowo (CI) — reszta na W11 | widok w polskim Excelu, porównanie podglądu Detailed |
| T26 | #31, #56, #58: E2E `verifyDraft` „draft survived interruption, identified a concurrent change, and applied only the selected field”, „manual and automatic sort retries were counted, rate-limited…”, `verifyDraftAfterWriteFailure` „T26 … survived the failed write and the restart…”, „T26 retry saved exactly one correction…”; brak oryginału: Rust `entry_drafts::tests::creating_from_missing_source_uses_new_id_and_preserves_audit_in_backup`; node `entryDraft.test.ts` | PASS (CI, Windows Server runner) | — |
| R01 | — | BLOCKED | brak konta Partner Center i podpisanego pakietu Store (D11) |
| R02 | #46, #55: MSIX (niepodpisany pakiet testowy `TrackerMaster.TestOnly`): „Update preserved the test client and preferences.”, „Uninstall preserved the database and preferences.”, „Reinstall reopened the test profile and preserved its data.” | częściowo (CI) — reszta na W11 | to samo na podpisanym pakiecie docelowym (BLOCKED: brak podpisanego buildu) |
| R03 | — | BLOCKED | brak podpisanego pakietu; SAC na W11 nie uruchomi niepodpisanego buildu |

**Podsumowanie (9de9f4c8; ponownie potwierdzone w logach `c5e49fa` i `f085a08`, §2b):**
- `PASS (CI, Windows Server runner)`: 13 scenariuszy — T01, T02, T03, T07, T08, T09, T11, T12, T14, T15, T17, T20, T26.
- Częściowo: 11 — T04, T05, T10, T13, T16, T18, T19, T21, T22, T24, T25.
- `NOT RUN`: T06, T23 (rzeczywisty sen).
- R01 i R03: `BLOCKED`; R02: częściowo.
- Według wymagań: 12/30 Must ma wszystkie scenariusze w `PASS (CI)`; 16 częściowo; PTT-10 `NOT RUN` (rzeczywisty sen); PTT-26 `BLOCKED` (R01). **Bramki DEV-15 i QA-01 pozostają zablokowane** do wykonania §7 na Windows 11 x64 z podpisanym pakietem.

## 2b. Funkcje wydania (zakres zamrożony 30.11.2026, stan `f085a08`)

Dowody pochodzą z przebiegu „Windows test build” [46673714445](https://github.com/maniczko/TrackerMaster/actions/runs/46673714445) na `f085a08` (push na `main`). Każdą linię `PASS:` i każdą nazwę testu poniżej sprawdziłem w logu tego przebiegu:

- **build** — job 142735655911: `cargo test` 214/214, `node --test` 234 + 13 + 16 = 263/263;
- **windows-application** — job 142743079335: 42 linii `PASS:`;
- **msix-lifecycle** — job 142743079373.

Zasady statusów są takie same jak w §2a. **`PASS (CI)` oznacza, że w CI sprawdzono całe zachowanie opisane w wierszu.** Zachowania zależne od fizycznego Windows 11, Store albo Excela pozostają `NOT RUN` lub `BLOCKED`, a cały wiersz ma wtedy status „częściowo”.

| Funkcja (karta, PR) | Dowód CI na `f085a08` | Status | Brak / do Windows 11 (§9) |
|---|---|---|---|
| **Uśpienie po #78** (B1: zapis uśpienia trwały przed powrotem z wywołania Windows; kolejka zdarzeń H5) | Rust, symulacja: `power_events::tests::suspend_is_committed_before_the_callback_returns`, `crash_during_sleep_leaves_the_period_unresolved_and_never_counts_it_as_work`, `a_busy_tracker_journals_the_suspend_and_the_resume_replays_it_once`, `replay_never_backdates_or_duplicates_a_period`, `a_resume_that_cannot_lock_is_never_invented`, `a_suspend_that_cannot_be_written_anywhere_is_counted_not_silent`; D4: `short_observed_sleep_is_counted_without_a_question_and_five_minutes_asks`. E2E `short-sleep`: „D4 short sleep — under 300000 ms counted as work without a question…” | logika: PASS (CI, symulacja); **rzeczywisty sen: NOT RUN** | T06/T23 na sprzęcie; **N5** (§10): uśpienie, a potem zabicie procesu lub utrata zasilania przed wybudzeniem (§9.7 O4c) |
| **Wyszukiwanie w historii** (DEV-41/TECH-15, #77, #80) | E2E `history-search`: „DEV-41 history search AC1, AC2, Ctrl+F/Esc, privacy, layout and 10k performance verified” (`zolc` → `żółć`, sumy = Raport, `1280×720` i `1024×576` jako emulacja 125%, 10 000 wpisów); node `historySearch.test.ts` | częściowo (CI) — reszta na W11 | prawdziwe 125/150% DPI, Narrator, wydajność w prawdziwym oknie |
| **Bezczynność i przypomnienia** (DEV-39/PTT-61, #76, #81; progi TECH-12 §7) | Rust `attention::tests::*`, `attention_settings::tests::*` (I01–I25 według §8); node `attentionSchedule.test.ts`; E2E `idle-reminders`: „DEV-39 attention settings persistence, idle/sleep distinction, totals, and stop_timer_at_idle_start verified” | częściowo (CI) — reszta na W11 | W1–W10 (TECH-12 §5.2): prawdziwa bezczynność, `Win+L`, RDP, sen, powiadomienia z pakietu Store, Focus Assist. E2E nie sprawdza banera `AttentionBanner` |
| **Wydajność 10k** (DEV-36, #87) | E2E `dev36-polish`: „DEV-36 10k perf, M1/M3/M5/M7/M8 audit fixes, 1280x720/125% DPI and timer continuity verified” (emulacja metryk CDP) | częściowo (CI) — reszta na W11 | pomiar w prawdziwym oknie WebView2 na Windows 11, prawdziwe DPI |
| **Autostart przy logowaniu** (DEV-18/PTT-40, #86; `StartupTask` w pakiecie) | Niepakowany build, E2E: „DEV-18 per-user Windows autostart toggles HKCU\Run cleanly … and --autostart leaves timer stopped”. Pakiet testowy, `msix-lifecycle`: „DEV-18 installed package declares StartupTask TrackerMasterStartup (Enabled=false)…”, „DEV-18 packaged autostart: StartupTask off by default, enabled and disabled through Windows, every state read back from Windows.”, sonda `AUTOSTART_PROBE` (wyłączony → włączony → wyłączony) | częściowo (CI) — reszta na W11 | **faktyczny start przy logowaniu: NOT RUN** (CI nie loguje się ponownie); `StartupTask` z tożsamością Store: BLOCKED do instalacji ze Store |
| **Eksport XLSX** (DEV-17/PTT-24, #85) | node: „DEV-17: XLSX generates a real OOXML zip package matching filters, sums and Polish characters”, „… treats formula-like user values safely…”, „… enforces client isolation, pending-sleep rules and leaves no empty file on cancel or error”; E2E, linia logu (nie `PASS:`, część scenariusza CSV/XLSX): „First window: downloaded real XLSX matched Report Details and Windows ZIP reader” | częściowo (CI) — reszta na W11 | **otwarcie w polskim Excelu: NOT RUN**; #85 N3 (sumy projektów o tej samej nazwie w „Podsumowaniu”) i N2 (pełny dysk przy pobieraniu: NOT RUN), oba w §10 |
| **Tryby 1 i 5 dni** (DEV-37, #83, #97) | E2E `calendar-modes`: „DEV-37 calendar day and 5-day modes, 10h vs 12h, 15 dense blocks, filter round-trip & DPI verified”, „PR #83 B1/B3 day and 5-day warnings follow the shown days; filter and date kept in every mode, one switch at a time”; node `calendarModel.test.ts` | częściowo (CI) — reszta na W11 | Narrator, prawdziwe 125% DPI, kilkugodzinny timer przez północ ze zmianą trybów; **N10** (§10) |
| **Przeciąganie i zmiana długości w kalendarzu** (DEV-38, #79, #101) | node `calendarDrag.test.ts`; E2E: dwie linie „DEV-38 drag …” (cytaty pod tabelą): przesunięcie i zmiana długości z dokładnością do sekundy, odmowa nakładania, błąd zapisu bez zmian i jedna korekta po ponowieniu, Alt+strzałki, Esc, uruchomiony timer nietknięty, wpisy z oczekującym snem i bezczynnością bez uchwytów; wyścig w teście E2E usunięty w #101 (`b65c47b`) | częściowo (CI) — reszta na W11 | prawdziwa mysz i touchpad, 125/150% DPI, Narrator; szkic po porzuconym błędzie (#79/#98 N1 w §10) |
| **Odświeżanie kalendarza po decyzjach spoza głównego okna** (N1 z #101, #102) | Rust `tests::period_decisions_change_the_snapshot_for_running_and_completed_entries`; node `snapshotSignature.test.ts`, `allClientsReportReads.test.mjs`, `reportRefresh.test.mjs`; E2E `outside-decision`: „#101 N1 decisions sent from the mini timer reached the main window's calendar within 15 s, without focus or any action in it (completed entry 4933 ms, running timer 4824 ms)” (`N1_TIMING`: 4868/4933 ms, 6181/4824 ms) | częściowo (CI) — reszta na W11 | odbiór decyzji z mini timera przy O5/O10 na Windows 11; **#102 N1/N2** (§10: wpisy starsze niż `LIMIT 500` migawki) |
| **Wariant produkcyjny Store** (#99) | job `build`, kontrola statyczna: Store pakuje tylko build `production`, Test tylko `testonly` (testy negatywne na prawdziwych EXE), parytet manifestów, `dist/` bez banera „Wersja testowa.”, bramka `Assert-GreenTestBuild.ps1` (strona fail closed), profil `pl.tracker.personal` na runnerze nietknięty | izolacja wariantów: PASS (CI, statycznie); **kandydat Store: NOT RUN** (budowa ręczna, §9.2); instalacja i działanie: BLOCKED | R01–R03, pierwsze uruchomienie na profilu produkcyjnym (§9.6); **N6/N7** i `unvirtualizedResources` (§10) |

Linie E2E DEV-38 z logu `windows-application` (job 142743079335), cytowane dosłownie:

> PASS: DEV-38 drag in the #83 views: 5-day drag Tue → Wed and Alt+→ Thu → Fri proposed, Fri → Sat refused; 1-day drag 09:00–10:30 saved, Alt+←/→ refused without navigating, Alt+↓ proposed (#22, #24); entries with pending or excluded sleep (#26) and idle (#27) have no handles and do not move by keyboard

> PASS: DEV-38 drag 09:00–10:00 → 11:00–12:00 (3600 s), end handle → 12:30 (5400 s, report +1800 s), overlap refused and a failed write left the block and the database unchanged with one retry saving one correction (#22), Alt+arrows kept 1827 s, Esc cancels, click opens the form, totals equal to the second, running timer untouched

Wariant produkcyjny (#99), linie `PASS:` z joba `build` (142735655911), w skrócie:
- Store packaging refused the isolated test build;
- Test packaging refused the production build;
- production frontend in dist: test banner absent;
- Store manifest = tested manifest except identity, names and the excluded data folder; one StartupTask (TrackerMasterStartup, off by default);
- MSIX build profile guard: Test packs only testonly, Store packs only production;
- application version 0.1.0 … Store package version 0.1.0.0;
- Store candidate gate refused `0000…` i `f085a08` w trakcie własnego przebiegu (`build=in_progress`) — bramka odmawia, dopóki przebieg nie jest zielony;
- Store packaging accepted the production build: `vatlar.TrackerMaster 0.1.0.0`, data `pl.tracker.personal` (static check, not uploaded).

Ten pakiet Store z joba `build` to wyłącznie kontrola statyczna. Nie został wysłany, zainstalowany ani uruchomiony i nie jest kandydatem do zgłoszenia. Kandydata buduje się osobno (§9.2).

**Regresja dotychczasowych scenariuszy na `f085a08`.** Linie `PASS:` cytowane w §2a są w logu 46673714445, w tym:
- T20 i PTT-36;
- T26;
- T27 (pełny dysk);
- `verifySecondLaunch`;
- konflikt skrótu;
- odzyskanie po wymuszonym zamknięciu;
- przywracanie kopii;
- DEV-14 w obu trybach;
- `msix-lifecycle`: aktualizacja, odinstalowanie i ponowna instalacja z zachowaniem danych pakietu testowego.

Statusy T01–T26 i R01–R03 w §2a są więc nadal aktualne. Żaden z nich nie zmienia się na lepszy bez Windows 11.

## 3. Procedury szczegółowe T01–T26 (statusy wykonania: §2a)

**T01 — start/stop i stan timera (PTT-01/02/08).** Dane: K-A / Wspólny / A1, zegar Windows bez modyfikacji. Kroki: uruchom aplikację offline; wybierz K-A, projekt i zadanie; naciśnij Start; odczekaj co najmniej 5 s, sprawdź stan w głównym oknie; Stop; zamknij i uruchom ponownie. Oczekiwane: dokładnie jeden zamknięty wpis K-A, czas nieujemny odpowiada rzeczywiście upływającemu czasowi, stan „zatrzymany”, ta sama historia po restarcie; brak drugiego bieżącego pomiaru.

**T02 — atomowe przełączanie A→B i retry (PTT-01/02/03).** Dane: aktywne A1 i istniejące A2; nieistniejący taskId 999999. Kroki: Start A1; wybierz Start A2; sprawdź wpisy; powtórz ten sam Start; spróbuj przełączyć na nieistniejący/archiwalny cel; w osobnym teście wywołaj wymuszony błąd transakcji SQLite. Oczekiwane: koniec A1 = początek A2 (jedna granica czasowa), tylko jeden aktywny timer; powtórzenie nie tworzy duplikatu; błędne żądanie zachowuje A2 i wycofuje wszystkie zmiany.

**T03 — globalny skrót i konflikt (PTT-04/06).** Dane: wybrany kontekst K-A/A1, drugie okno aplikacji, inny program zajmujący skrót. Kroki: przypisz dopuszczalny skrót, aktywuj inny program, wywołaj Start/Stop; uruchom konfliktujący skrót i spróbuj zapisać konfigurację; uruchom ponownie aplikację. Oczekiwane: skrót działa globalnie tylko w przypisanym kontekście, nie uruchamia dwóch timerów; konflikt jest czytelnie sygnalizowany, bez przejęcia zajętej kombinacji; ustawienie utrzymuje się zgodnie z decyzją. Fizyczny USB PTT-05 (Should) testować osobno, nie jest bramką MVP.

**T04 — zamknięcie okna, tray, powrót (PTT-07/08/37).** Dane: aktywne A1. Kroki: zamknij główne okno przy działającym timerze; otwórz je przez tray; sprawdź widget i ponownie otwórz główne okno; spróbuj jawnie zakończyć proces z timera. Oczekiwane: zamknięcie okna nie gubi stanu; tray przywraca ten sam wpis; jawne zakończenie ma poprawny dialog, nie zamraża okien i nie gubi danych.

**T05 — crash/restart/recovery (PTT-09).** Dane: A1 pracujący 1–2 min, plik SQLite w profilu VM. Kroki: zakończ proces wymuszeniem bez Stop; uruchom ponownie, odczytaj listę nierozstrzygniętych pomiarów/szkiców; anuluj próbę rozstrzygnięcia, a następnie świadomie rozstrzygnij i uruchom ponownie. Oczekiwane: brak automatycznego dopisywania niezweryfikowanego czasu; użytkownik widzi stan wymagający decyzji; anulowanie nie usuwa szkicu; poprawne potwierdzenie tworzy co najwyżej jeden poprawny wpis i zachowuje ślad audytowy.

**T06 — rzeczywiste uśpienie i powrót (PTT-10).** Dane: timer A1, odczyty licznika czasu przed i po sleep. Kroki: włącz pomiar, uśp Windows w VM/laptopie; wybudź po kilku minutach; obejrzyj pomiar i raport/CSV przed rozstrzygnięciem; świadomie zaakceptuj lub odrzuć czas snu, sprawdź sumy. Oczekiwane: uśpienie jest jawnie oznaczone; niezaakceptowany czas nie zwiększa potwierdzonego czasu pracy ani finalnego CSV; akceptacja/odrzucenie jest jednokrotne i audytowalne. Rejestrować ograniczenia krótkiego snu/zmiany liczników. **Krótkie uśpienie (D4, decyzja PO 23.11.2026, schemat v14):** sen krótszy niż 5 min (wybudzenie − uśpienie < 300 000 ms, stała `SHORT_SLEEP_AUTO_INCLUDE_MS`) jest wliczany do pomiaru bez pytania: bez banera i listy „Uśpienie do rozstrzygnięcia”, bez stanu „Do weryfikacji”, zapis `decision='auto_included'` z `decided_ms` równym czasowi wybudzenia. Sen od 5 min wzwyż (granica włącznie) i każdy niezakończony okres: bez zmian według D4-A (pytanie, brak w CSV do decyzji). Wykonać dwa przebiegi: krótki (1–2 min) — czas wliczony w licznik, raport i CSV, brak pytania; długi (≥ 5 min) — pytanie jak wyżej. Granice 299 999 / 300 000 ms i 1 s są w testach Rust; E2E Windows (`short-sleep`) sprawdza zapis aplikacji na danych syntetycznych, nie fizyczny suspend.

**T07 — CRUD i izolacja danych (PTT-11/12/13).** Dane: K-A i K-B, w obu projekt „Wspólny”, zadania A1 i B1. Kroki: offline utwórz obie hierarchie; dodaj wpisy; spróbuj przypisać zadanie B1 do projektu K-A i sprawdzić obcy projectId; zmień nazwę jednej pozycji; restart. Oczekiwane: ID i relacje trwałe, brak cichego przenoszenia historii, nieistniejący lub obcy identyfikator jest odrzucony bez częściowego zapisu.

**T08 — archiwum klienta/projektu/zadania (PTT-14).** Dane: K-A z dwoma projektami, jeden z aktywnym timerem. Kroki: spróbuj archiwizować aktywny cel; zatrzymaj timer, archiwizuj projekt i klienta; przywróć tylko klienta, następnie jeden projekt, następnie zadanie. Oczekiwane: brak archiwizacji w trakcie aktywnego pomiaru, brak kaskadowego odarchiwizowania projektów po przywróceniu klienta, wpisy historyczne zachowane i dostępne w raportach, archiwalne pozycje nie są oferowane dla nowego Start.

**T09 — historia i trwałość (PTT-14/16).** Dane: A1/A2 i B1, co najmniej trzy zakończone wpisy. Kroki: wyświetl historię z datą/klientem/projektem/zadaniem; restart, archiwizuj zadanie, ponownie wyświetl historię. Oczekiwane: te same ID, zakresy i klient; archiwizacja nie usuwa historii.

**T10 — ręczne wpisy i overlap (PTT-17/19).** Dane: A1 09:00–10:00, drugi wpis 09:30–10:30, trzeci 10:00–11:00 i powtórzona godzina DST. Kroki: dodaj pierwszy; spróbuj nałożenia; dodaj stykający się; próbuj nieistniejącej/powtórzonej lokalnej godziny bez rozstrzygnięcia. Oczekiwane: overlap odrzucony, stykanie zaakceptowane, DST nie jest przeliczany zgadywaniem, poprzedni wpis niezmieniony.

**T11 — korekta i audyt (PTT-18/19).** Dane: A1 09:00–10:00, A2 11:00–12:00. Kroki: zmień A1 na 09:00–10:30; sprawdź historię wartości; spróbuj zmienić A1 na zakres kolidujący z A2; zasymuluj błąd zapisu. Oczekiwane: jedna udana atomowa korekta wraz z historią, nieudana korekta bez zmian i z zachowanymi wartościami. Usuwanie PTT-21 ma priorytet Should — jego regresję wykonać dodatkowo, nie zastępuje T11.

**T12 — raport klienta (PTT-20).** Dane: K-A = 2h w jednym dniu, K-B = 3h (również projekt nazwany „Wspólny”); jeden wpis usunięty, jeden aktywny, jeden pending. Kroki: filtr K-A, K-B i świadomy widok „wszyscy”; zmień okres i grupowanie; porównaj sumy z historią. Oczekiwane: K-A=2h, K-B=3h, razem 5h tylko gdy wybrano wszystkich; wpisy usunięte i niezatwierdzone nie zawyżają sum; filtr nie zmienia się sam po odświeżeniu.

**T13 — podgląd i eksport jednego klienta (PTT-22/23/38).** Dane: K-A i K-B, opisy z polskimi znakami, średnikiem, cudzysłowem i nową linią; wpis przekraczający 24h. Kroki: wybierz K-A i okres, przygotuj podgląd, porównaj ID/liczby/czasy; pobierz CSV po potwierdzeniu; otwórz w polskim Excelu i parserze CSV; próbuj odpowiedzi backendu z obcym klientem/duplikatem ID. Oczekiwane: UTF-8 BOM, separator `;`, quoting, pełne sekundy i HH:MM:SS bez modulo 24h, daty IANA; podgląd = źródło pliku, brak wpisów K-B i brak powtórzonych ID, niezgodność powoduje odmowę eksportu. Testy PR #3 są automatyczne; QA GUI pozostaje osobny.

**T14 — backup i restore (PTT-25).** Dane: dwaj klienci z historią, otwarty timer, WAL aktywny, niezależna testowa kopia SQLite. Kroki: wykonaj kopię przy aktywnym timerze, sprawdź integralność; zakończ timer; wskaż kopię, obejrzyj podgląd, anuluj, potem świadomie potwierdź; spróbuj przywrócić uszkodzoną/nowszą kopię. Oczekiwane: spójny snapshot bez brakujących wpisów, brak zmian produkcyjnej bazy przed potwierdzeniem; odmowa złej kopii bez utraty danych, kopia bezpieczeństwa przed podmianą, restart po restore, brak stale działań innych okien.

**T15 — ochrona lokalnych danych (PTT-26).** Dane: dwa osobne standardowe profile Windows; fikcyjne nazwy klientów i opisy. Kroki: zainstaluj/uruchom aplikację w profilu A, utwórz bazę i kopię; sprawdź ścieżkę i ACL, logi, pakiet/ZIP, uprawnienia dostępu profilu B; przeanalizuj politykę sekretów. Oczekiwane: brak produkcyjnych baz w repo/paczce, brak wycieku opisów/tokenów/sekretów do logów; baza w odpowiednim per-user AppData; profil B nie otrzymuje cudzej bazy. Backup nie jest domyślnie szyfrowany: odnotować ryzyko i wymagany poziom ochrony.

**T16 — pełny cykl offline (PTT-01/11/32).** Dane: obaj klienci, projekty i zadania, dzienny zestaw kilku pomiarów. Kroki: wyłącz internet przed startem; wykonaj lokalne CRUD, Start/Switch/Stop, historię, raport i CSV, restart; dopiero po teście przywróć internet. Oczekiwane: żadna kluczowa czynność MVP nie wymaga Notion/tokena ani połączenia; wszystkie ID i dane pozostają po restarcie, raport zgodny z zapisami.

**T17 — jedna instancja (PTT-33).** Dane: aktywne okno i timer K-A. Kroki: uruchom `tracker-master.exe` drugi raz w tym samym profilu; sprawdź liczbę procesów i otwarte SQLite; uruchom z drugiego standardowego profilu Windows. Oczekiwane: nie ma drugiego zapisu do tej samej bazy ani drugiego timera; pierwsza sesja pozostaje responsywna; profil B ma własną izolowaną bazę.

**T18 — zegar i strefa (PTT-34).** Dane: aktywny timer, strefa raportu Europe/Warsaw. Kroki: w VM przesuń zegar Windows w przód i wstecz, zmień strefę systemową; wróć do poprawnej daty i restart. Oczekiwane: brak ujemnego/zawyżonego czasu akceptowanego milcząco; niepewność wymaga ręcznego rozstrzygnięcia; strefa raportu nie zmienia się wskutek samej zmiany strefy komputera.

**T19 — północ, DST i precyzja (PTT-20/35/38).** Dane: wpis 23:50–00:10 przez granicę dnia; dni 29.03.2026 (23h) i 25.10.2026 (25h) w Europe/Warsaw; wpis >24h. Kroki: porównaj przypisanie sekund do lokalnych dat, raport miesięczny, podgląd CSV i sumę z pełnego wpisu. Oczekiwane: żadna sekunda nie jest podwójnie liczona; pełen przedział ma sumę części; DST liczone z faktycznego czasu, nie przez stałe 86400 s na dzień; CSV zgodne z raportem w wybranym okresie.

**T20 — błąd SQLite / brak miejsca (PTT-02/36).** Dane: aktywny timer A1, kopia bazy testowej. Kroki: w VM ustaw bazę read-only lub zasymuluj brak miejsca; spróbuj Stop/Switch/korekty; przywróć możliwość zapisu i powtórz operację. Oczekiwane: żadnego fałszywego „Zapisano”; brak utraty/duplikacji wpisów, transakcja atomowa, jednoznaczny komunikat i bezpieczne ponowienie.

**T21 — świadome zakończenie (PTT-07/37).** Dane: aktywny A1; otwarte główne okno i widget. Kroki: w tray wybierz „Zakończ aplikację”, odmów lub anuluj, a następnie zatrzymaj pomiar i zakończ; uruchom ponownie. Oczekiwane: po anulowaniu aplikacja odpowiada i timer nadal działa; po świadomym zakończeniu zapis i historia są poprawne, żadna ścieżka dialogu nie zawiesza aplikacji.

**T22 — CSV injection i polskie znaki (PTT-22/39).** Dane: nazwy i opisy rozpoczynające się `=`, `+`, `-`, `@`, tabulatorem/nową linią; `Zażółć gęślą jaźń`, `"test";` i wielowierszowy opis. Kroki: podgląd, eksport CSV, otwórz w arkuszu i zweryfikuj cytowanie; ponownie odczytaj oryginalny wpis w SQLite. Oczekiwane: żaden tekst użytkownika nie jest wykonany jako formuła, polskie znaki i nowe linie zachowane, eksport nie modyfikuje opisu źródłowego.


**T23 — wiele okresów uśpienia i decyzje po restarcie (PTT-09/10/20).** Dane syntetyczne: A1, 10:00–11:00 praca, S1 sen 11:00–12:00, praca 12:00–12:30, S2 sen 12:30–13:00, praca 13:00–14:00. Osobny przypadek: brak czasu wybudzenia. Kroki: rzeczywisty suspend/resume Windows 11 x64, identyfikacja S1/S2, odłożenie decyzji „Później”, restart, odczyt listy i banera 10 sekund, wpisanie brakującej godziny (gdy potrzeba), doliczenie wyłącznie S1, odrzucenie S2, ponowne wykonanie tej samej operacji i kolejne restarty. Oczekiwane: 2h30m pracy + 1h30m pending przed decyzją; po doliczeniu S1 — 3h30m pracy; po odrzuceniu S2 — nadal 3h30m; brak automatycznego dopisywania, podwójnego naliczenia i nadpisania granic (S1 i S2 trwają ≥ 5 min, więc reguła krótkiego uśpienia ich nie dotyczy). Dodatkowy przypadek D4 (schemat v14): S3 — krótki sen 2 min w pracy 13:00–14:00 — wliczony automatycznie, nie pojawia się na liście ani w banerze; sumy przed i po decyzjach bez zmian (2h30m pracy + 1h30m pending, potem 3h30m), bez podwójnego naliczenia S3. UI nie blokuje timera przy odroczeniu, a okres z nieznanym końcem wymaga jawnej korekty; Summary/Detailed/CSV zgodne ze stanem decyzji.

**T24 — strefa IANA, filtr dat, presety i DST (PTT-20/34/35).** Dane: źródło UTC 2026-01-31 23:30–2026-02-01 00:30 (3600 s), filtr styczniowy oraz instant referencyjny 2026-11-15 23:30Z. Kroki: wyświetl Europe/Warsaw, wybierz Europe/London i „Anuluj”, następnie „Zastosuj”; powtórz z błędem trwałego zapisu ustawienia i dla presetów „Dzisiaj”/„Ten tydzień”; sprawdź restart, powrót do Warszawy oraz daty DST. Oczekiwane: w Warszawie styczeń 0 s, luty 3600 s; w Londynie styczeń 1800 s, luty 1800 s, bez zmiany całkowitego czasu i entryId; anulowanie/błąd persist niczego nie zapisują; ręcznie wskazane daty filtra pozostają takie same, presety względne przeliczają lokalny dzień (Warszawa 16.11, Londyn 15.11); eksport i Detailed pokazują te same wkłady.

**T25 — finalny kontrakt 12 kolumn CSV (PTT-20/22/23/35/38/39).** Dane: ukończony wpis 23:30–01:30 przez północ (7200 s), dwóch klientów A/B, rozliczalne i nierozliczalne wpisy, tekst z polskimi znakami, średnikiem, cudzysłowem, nową linią oraz potencjalną formułą; czas ponad 24 h. Kroki: wygeneruj podgląd Detailed i CSV dla pojedynczego dnia, całego okresu i każdego klienta; porównaj zapisane bajty oraz widok polskiego Excela, przetestuj Europe/Warsaw i DST. Oczekiwane: dokładnie 12 zatwierdzonych polskich kolumn w kolejności: ID, klient, projekt, zadanie, opis, start, koniec, rozliczalność, całkowite sekundy, całkowite HH:MM:SS, sekundy w okresie, HH:MM:SS w okresie; 1 wiersz na oryginalny ukończony wpis; UTF-8 z pojedynczym BOM, separator średnik, cytowanie i ochrona przed CSV injection, wartości Tak/Nie, lokalne ISO8601 z offsetem, bez zaokrągleń, brak zawijania czasu po 24h. Dla pełnego wpisu 7200 s, a dla odpowiednich dni wkład 1800 s i 5400 s; bez obcych klientów, aktywnych i nierozstrzygniętych sekund w sumach. Zawartość CSV zgodna z podglądem, bez zmian w bazie źródłowej.

**T26 — szkice po awarii i preferencje sortowania (PTT-09/18/36).** Dane: formularz edycji E1, lokalny szkic, później zmodyfikowany bądź usunięty oryginał oraz dwa oczekujące szkice. Kroki: zmień formularz, odczekaj około 1 s bez wpisywania i wywołaj blur, wymuś zamknięcie procesu i restart; odłóż powiadomienie do końca sesji, sprawdź listę „Szkice (N)”, konflikt wersji E1, brak oryginału i ręczne odtworzenie nowego wpisu ze śladem pochodzenia; wybierz „Najnowsze/Najstarsze”, wykonaj restart, zasymuluj błąd persist, automatyczne ograniczone ponowienia i ręczne „Spróbuj ponownie”. Oczekiwane: szkice zachowane bez automatycznego usunięcia i bez cichego nadpisania oryginału, trwały audyt pochodzenia, poprawny porządek i zapamiętanie preferencji; przy błędzie zapisu preferencja działa w bieżącej sesji z ostrzeżeniem, a ręczne retry nie resetuje limitu automatycznych prób. Status wykonania: §2a.

## 4. Dodatkowe bramki D11 wydania Store (statusy: §2a — R01/R03 BLOCKED, R02 częściowo)

**R01 — prawdziwe MSIX i Private audience.** Dane: konto MSA właściciela (bez wpisywania adresu do dowodów), drugie niezaproszone MSA, czysty Windows 11 x64. Kroki: zweryfikuj zatwierdzony pakiet w Store, pozytywny pobór przez właściciela, negatywna próba obcego konta także z bezpośrednim linkiem. Oczekiwane: produkt Free, prywatna grupa tylko z MSA właściciela, brak nieautoryzowanego pobrania, nie rozszerzano grona testerów. Nie tworzyć konta/nie publikować bez osobnej operacyjnej autoryzacji.

**R02 — trwałość po uninstall/reinstall MSIX.** Dane: K-A/K-B, ID, wpisy, korekty, backupy, ustawienia, zapisane hashe. Kroki: na rzeczywistym podpisanym pakiecie utwórz dane, aktualizuj wersję, odinstaluj normalnie, ponownie zainstaluj w tym samym profilu; sprawdź zarówno bazę główną, jak i WAL/SHM, ID i ustawienia. Oczekiwane: dedykowany **niewirtualizowany per-user AppData** zgodnie z ostatnią decyzją D11; żadnego wyzerowania danych po normalnym uninstall; migracje zachowują wszystkie relacje i historię. Nie domniemywać tego z działania Tauri `app_data_dir` ani testu debug EXE.

**R03 — podpis i reputacja / aktualizacja.** Dane: finalny Store MSIX, hash artefaktu, wersje N i N+1, Windows 11 x64 z aktywnymi zabezpieczeniami. Kroki: zweryfikuj tożsamość/podpis Store, instalację i uruchomienie, upgrade z wpisami klientów; sprawdź zdarzenia ochrony Windows. Oczekiwane: prawidłowa sygnatura i działające uruchomienie bez wyłączenia Smart App Control; brak utraty czasu i danych po upgrade; brak sekretów/poufnych danych w artefaktach. Sam zielony `cargo test` lub `tauri build --no-bundle` = niewystarczający dowód.

## 5. Minimalny zapis wyniku (dla każdego Txx / Rxx)

| Pole | Wymagane |
|---|---|
| Test ID / wymagania | Np. `T14 / PTT-25` |
| Wykonawca i niezależny recenzent | Identyfikator, nie tajne dane konta |
| Commit / tag / SHA-256 pakietu | Konkretna testowana wersja |
| Środowisko | Windows 11 build, x64, tryb ochrony, profil, MSIX |
| Dane fikcyjne | ID klienta/projektu/wpisu i okres, bez realnych danych |
| Kroki, actual vs expected | Wypełnione podczas wykonania |
| Wynik | PASS / FAIL / BLOCKED / NOT RUN |
| Dowody | Link do logu/zdjęcia/raportu, bez sekretów |
| Defekt / ponowienie | ID zgłoszenia, data poprawki i ponowny wynik |

**Brama DEV-15:** wszystkie 30 pozycji Must muszą mieć wykonane testy, łącznie z nowymi T23–T26, bez krytycznych FAIL/BLOCKED, a scenariusze T05/T06/T13/T14/T15/T16/T20 oraz R01–R03 muszą być poparte dowodami odpowiednio do bieżącej D11. Wymaganie „niezależna QA” w QA-01 jest osobne — autor kodu nie zatwierdza samodzielnie wydania. Brak podpisanego/instalowalnego MSIX, testu realnego sleep, migracji, braku mieszania klientów lub przywracania = **BLOCKED**, a nie PASS.

## 6. Otwarte uzgodnienia i kontrola aktualności

- **D11 i D12 zatwierdzono biznesowo 17.11.2026** (Status Zrobione, Akceptacja Zatwierdzone). D11: Windows 11 x64, Microsoft Store MSIX Private audience, konto Individual i jedyne osobiste MSA właściciela, trwałe niewirtualizowane per-user AppData po uninstall/reinstall. Poprzednie NSIS/OneDrive/płatne podpisywanie to historie propozycji, nie obowiązujący kanał wydania. D12: UTC/IANA/DST, indywidualne pending, nieblokujące przypomnienia, Detailed/CSV i odzyskiwane szkice. Obie decyzje nie wymagają ponownego głosowania PO.
- Akceptacja D11/D12 nie oznacza odbioru żadnego DEV ani wykonania testów. Wiele kart PTT ma nadal Akceptacja=Propozycja. TECH-06 ocenia kompletność *planu*; QA-01/DEV-15 oceniają rzeczywiście uruchomione testy i pozostają osobne.
- Przy nowym Must zmienić macierz, dodać scenariusz i ponownie zrewidować bramkę; nie zaliczać pokrycia testem, który nie spełnia nowego kontraktu.
- Pokrycie scenariuszami = plan. Pokrycie wdrożeniem = osobny przegląd GitHub. Pokrycie wykonaniem = zarejestrowany wynik QA. Te trzy poziomy raportować oddzielnie.

## 7. Runbook odbioru Windows 11 (do wykonania po otrzymaniu podpisanego buildu)

**Kolejność dla wydania 30.11.2026:** najpierw §9 (kandydat, zgłoszenie, pierwsze uruchomienie, odbiór O1–O15). Ta sekcja to pełna sekwencja T01–T26 na VM, uzupełniająca.

**Warunek wejścia:** podpisany pakiet docelowy, czyli MSIX ze Store (D11) lub pakiet podpisany zaakceptowanym certyfikatem. Do tego czasu cały runbook ma status `BLOCKED` (brak podpisanego buildu). **Nie wyłączać Smart App Control ani innych zabezpieczeń**, żeby uruchomić niepodpisany build. Zasady z §1 obowiązują bez zmian.

### 7.1 Przygotowanie środowiska

1. VM lub osobny komputer z czystym **Windows 11 x64**. Zrób migawkę „przed instalacją”, żeby móc powtarzać scenariusze destrukcyjne (T05, T18, T20).
2. Dwa konta **standardowe** (bez uprawnień administratora): **QA-A** (główne) i **QA-B** (T15, T17). Administrator służy tylko do zmiany zegara lub strefy (T18) i skalowania (UIQ-09). Aplikację uruchamia zawsze konto standardowe.
3. Strefa systemowa `Europe/Warsaw`. Format regionalny polski (dla Excela w T13, T22, T25). Do T13/T22/T25 potrzebny jest Excel lub inny arkusz z polskimi ustawieniami.
4. Zainstaluj pakiet z docelowego kanału (R01/R03): w Store przez zaproszone MSA właściciela, w pozostałych przypadkach podpisany MSIX.

### 7.2 Metadane do zapisu przed testami (bez danych kont)

| Pole | Jak odczytać (tylko odczyt) | Wartość |
|---|---|---|
| Build Windows / architektura | `winver` lub `Get-ComputerInfo -Property OsName,OsBuildNumber,OsArchitecture` | |
| Commit / tag źródła | SHA z opisu wydania (`source_sha` z `candidate.txt`, §9.2; wydanie 30.11.2026: `f085a08`) | |
| Wersja i nazwa pakietu | `Get-AppxPackage -Name vatlar.TrackerMaster` (Store) lub `*TrackerMaster*` → `Version`, `PackageFullName` | |
| SHA-256 pakietu | `Get-FileHash -Algorithm SHA256 <plik .msix>` (przy instalacji z pliku) lub identyfikator przesyłki Store | |
| Stan Smart App Control | Zabezpieczenia Windows → Kontrola aplikacji i przeglądarki → Smart App Control (Włączone/Ewaluacja/Wyłączone). Tylko zapisać, **nie zmieniać** | |
| Strefa systemowa i raportu | `Get-TimeZone`; w aplikacji: Raport → strefa raportowania | |
| Ścieżka danych | `C:\Users\<konto>\AppData\Roaming\pl.tracker.personal`, sprawdzona w Eksploratorze po pierwszym starcie. Dla MSIX według D11 ma to być ta sama, niewirtualizowana ścieżka. Jeśli dane trafiają do `C:\Users\<konto>\AppData\Local\Packages\<PFN>\LocalCache\Roaming\pl.tracker.personal`, zapisz faktyczną ścieżkę i oznacz R02 jako FAIL | |
| `user_version` SQLite | Panel „Kopia zapasowa” → „Utwórz kopię”. Na **kopii** (nie na bazie roboczej) odczytaj nagłówek SQLite, bajty 60–63 big-endian: `$b=[IO.File]::ReadAllBytes('<ścieżka kopii>'); [BitConverter]::ToInt32(@($b[63],$b[62],$b[61],$b[60]),0)`. Oczekiwane `LATEST_SCHEMA_VERSION` z commitu (15 na `f085a08`; 13 na `9de9f4c8`). „Sprawdź bazę” pokazuje tylko liczności. | |
| Wykonawca / niezależny recenzent | identyfikatory (§5) | |

### 7.3 Dane syntetyczne

Jak w §1: **K-A „Test Alfa”** i **K-B „Test Beta”**, w każdym projekt **„Wspólny”** (odrębne ID). Zadania **A1, A2** (K-A) i **B1** (K-B). Wpisy z 2026-03-29 i 2026-10-25 do testów DST w `Europe/Warsaw`. Do T13, T22 i T25: opisy z polskimi znakami (`Zażółć gęślą jaźń`), średnikiem, cudzysłowem, nową linią i początkiem `=`, `+`, `-`, `@`. Żadnych danych prawdziwych klientów.

### 7.4 Kolejność scenariuszy

Szczegółowe kroki i pełne oczekiwane wyniki są w §3. Każdy wynik zapisz według §5. W kolumnie „Dowód” wpisz nazwę pliku zrzutu lub logu (np. `T05-recovery-banner.png`, `T13-csv-excel.png`, `T20-error.png`) albo link.

| Krok | Scenariusz | Działanie (skrót) | Oczekiwany wynik (skrót; pełny w §3) | Dowód | Wynik |
|---|---|---|---|---|---|
| 1 | R03, R01 | Instalacja z docelowego kanału; drugie, niezaproszone MSA próbuje pobrać | Podpis prawidłowy, uruchomienie przy aktywnym SAC; obcy MSA nie pobiera | | |
| 2 | T16 (otwarcie) | **Odłącz sieć** przed pierwszym startem; kroki 3–12 wykonuj offline | Brak wymagań sieci w kluczowych czynnościach | | |
| 3 | T07 | Utwórz K-A/K-B, projekty, zadania; restart | ID i relacje trwałe, obce przypisanie odrzucone | | |
| 4 | T01, T02 | Start A1 ≥5 s, Stop; Start A1 → Start A2; restart | Jeden wpis na pomiar, wspólna granica, jeden aktywny timer | | |
| 5 | T03 | Ustaw skrót, użyj go przy innym oknie na pierwszym planie; konflikt z innym programem; restart | Działa globalnie, konflikt czytelny, stary skrót zachowany | | |
| 6 | T04, T21 | X przy aktywnym A1 → przywróć z **ikony w zasobniku**; widget; „Zakończ aplikację” → Anuluj, potem Stop i zakończ | Stan zachowany; po Anuluj timer trwa; brak zawieszenia | | |
| 7 | T17 | Drugi start `TrackerMaster` z menu Start przy otwartej aplikacji | Wraca istniejące okno, brak drugiego procesu/timera | | |
| 8 | T08, T09 | Archiwizacja/przywracanie zadania, projektu, klienta; Historia | Historia nienaruszona, archiwum blokuje nowy Start | | |
| 9 | T10, T11 | Ręczne wpisy z nakładaniem i stykaniem; korekta i konflikt; godzina DST | Overlap odrzucony, stykanie OK, jedna rewizja na korektę | | |
| 10 | T12, T19, T24 | Raport K-A/K-B/wszyscy; północ, 23/25-godzinne dni; zmiana strefy raportu (Anuluj/Zastosuj), presety, restart | Sumy zgodne z §3 T12/T19/T24 | | |
| 11 | T13, T22, T25 | Podgląd i CSV dla K-A; otwarcie w polskim Excelu | 12 kolumn, BOM, `;`, brak wykonania formuł, brak K-B, zgodność z podglądem | | |
| 12 | T16 (zamknięcie) | Restart offline; potem **przywróć sieć** | Dane i raport zgodne po restarcie | | |
| 13 | T05 | Wymuś zakończenie procesu przy aktywnym A1 (Menedżer zadań); restart; anuluj, potem rozstrzygnij | Brak automatycznego dopisania czasu, jeden wpis po decyzji | | |
| 14 | T26 | Edycja wpisu bez zapisu → wymuszone zamknięcie → restart → „Szkice (N)”; konflikt wersji; sortowanie | Szkic zachowany, bez nadpisania oryginału, preferencja zapamiętana | | |
| 15 | T20 | Wyłącznie na **migawce VM**; po teście przywróć migawkę. **(a) Tylko do odczytu:** start A1, zakończ proces w Menedżerze zadań (wpis zostaje otwarty, jak w T05). Przy zamkniętej aplikacji: `attrib +R "C:\Users\<QA-A>\AppData\Roaming\pl.tracker.personal\tracker.sqlite3"`. Uruchom aplikację, spróbuj rozstrzygnąć lub zakończyć wpis, Switch i korektę. Potem zamknij aplikację, `attrib -R …`, uruchom ponownie i rozstrzygnij wpis raz. Atrybut ustawiany przy działającej aplikacji nie działa na już otwarty uchwyt SQLite, dlatego tylko przy zamkniętej. **(b) Brak miejsca:** konto administratora tworzy mały dysk VHDX (np. 64 MB, `New-VHD`/Zarządzanie dyskami, litera `Z:`). Przy zamkniętej aplikacji przenieś katalog danych QA-A na `Z:\tm-data` i utwórz łącze `mklink /J "C:\Users\<QA-A>\AppData\Roaming\pl.tracker.personal" Z:\tm-data`. Uruchom aplikację, start A1, wypełnij dysk (`fsutil file createnew Z:\filler <rozmiar>` do ~0 B wolnego). Spróbuj Stop, Switch i korekty, usuń `Z:\filler`, ponów | (a) aplikacja odmawia startu z czytelnym komunikatem albo każdy zapis kończy się błędem bez zmiany danych. (b) Błąd bez fałszywego „Zapisano”. W obu: aktywny wpis bez zmian, brak duplikatów, jedno udane ponowienie po przywróceniu zapisu | | |
| 16 | T14 | Kopia przy aktywnym timerze; Stop; przywróć z podglądem (Anuluj, potem Potwierdź); zła i nowsza kopia | Kopia bezpieczeństwa przed podmianą, odmowa złej kopii | | |
| 17 | T18 | Konto administratora: zegar w przód i w tył, zmiana strefy systemowej; powrót i restart | Brak cichego ujemnego/zawyżonego czasu; strefa raportu bez zmian | | |
| 18 | T06, T23 | **Rzeczywisty sen/wybudzenie** (Start → Zasilanie → Uśpij); scenariusz S1/S2 z §3 T23; „Później”, restart, decyzje; osobno krótki sen 1–2 min (D4, schemat v14) | Sen jawnie oznaczony, pending poza sumą do decyzji, sumy jak w §3; krótki sen < 5 min wliczony bez pytania i bez banera, sen ≥ 5 min pyta | | |
| 19 | T15 | Konto QA-B: uruchom aplikację; w Eksploratorze i PowerShell spróbuj otworzyć `C:\Users\<QA-A>\AppData\Roaming\pl.tracker.personal` (dla MSIX: ścieżka zapisana w §7.2), w tym `tracker.sqlite3` i `backups\` | Odmowa dostępu; QA-B ma własną pustą bazę w `C:\Users\<QA-B>\AppData\Roaming\pl.tracker.personal` | | |
| 20 | R02 | Aktualizacja do N+1, odinstalowanie, ponowna instalacja (QA-A) | Baza, kopie, ustawienia i ID zachowane | | |
| 21 | UIQ-09 | Skalowanie 100%, 125%, 150% (Ustawienia → System → Ekran); główne okno, mini timer, dialogi, raport | Brak obciętych tekstów i poziomego przewijania, cele ≥24×24 px, czytelne etykiety; zrzut na każdą skalę | | |
| 22 | Dostępność | **Narrator** (Ctrl+Win+Enter): licznik, Start/Stop, wyszukiwarka projektu, menu ⋯ w Historii, dialogi zamknięcia/szkicu | Nazwy i stany ogłaszane, logiczna kolejność fokusu, Escape zwraca fokus | | |

**Poza MVP:** tryb ciemny (dark mode) — decyzja PO z 23.11.2026, przeniesiony do V1.1. Nie testować go jako bramki; ewentualne obserwacje zapisać jako informacyjne.

### 7.5 Kryteria zamknięcia DEV-15 / QA-01

- Wszystkie 30 pozycji Must z §2 mają wykonane scenariusze na Windows 11 x64 z podpisanym pakietem i wynik `PASS`. Status „częściowo (CI)” z §2a nie wystarcza.
- T05, T06, T13, T14, T15, T16, T20 oraz R01–R03 mają dowody (zrzut lub log) według §5.
- Brak krytycznych `FAIL`/`BLOCKED`. Każdy defekt ma zgłoszenie i ponowny wynik.
- UIQ-09 (125%/150%) i Narrator bez blokujących usterek (UIQ). Dark mode nie jest kryterium (V1.1).
- Niezależny recenzent QA potwierdza wyniki. Autor kodu nie zatwierdza wydania samodzielnie (QA-01).

## 8. PTT-61 / DEV-39 (Bezczynność i przypomnienia) — w wydaniu 30.11.2026

Zmiana planu: zakres był planowany jako V1.1. Po scaleniu #81 jest w zamrożonym zakresie wydania. Status na `f085a08` jest w §2b, a odbiór na Windows 11 w §9.7, wiersze O5 i O6.

- **Dowody automatyczne CI (bez fizycznego Windows 11):**
  - **Rust (`attention::tests::*`, `attention_settings::tests::*`, `sleep_periods::tests::*`, `power_events::tests::*`, `tests::*` w `main.rs`, `optional_task_migration::tests::*`):** stan po poprawkach recenzji PR #81 (B1, B2, W1). Pokryte: `I01–I11`, `I12`, `I13`, `I14` (skok zegara do przodu i do tyłu, także przy otwartym okresie), `I15`, `I15b`, `I15c` (także odmowa dla odzyskiwanego wpisu i rozjechanego zegara), `I17`, `I19`, `I20`, `I22`, `I23`, `I24`. Częściowo: `I12b` (tylko start sprzed wpisu), `I18` (bez przypadku działającego timera i dnia wolnego), `I21` (bez odmowy „Zatrzymaj” z nieaktualnym `expected_active_id`), `I25` (skan tylko `attention.rs`). Nie dotyczy: `I16` (opcjonalny, PR 5).
  - **Licznik przy otwartej bezczynności (O2a, I03):** projekcja aktywnego wpisu z otwartym okresem `idle` jest zweryfikowana, a nie „niepewna”; praca kończy się na początku okresu, reszta jest pending. Testy Rust (`running_periods…`, `open_idle_period_with_verified_clocks…`) i node (`miniTimer`, `reportDay`, `calendarMonthModel`: brak doliczania „na żywo” przy otwartej bezczynności).
  - **Node (`tests/attentionSchedule.test.ts`, `tests/designTokens.test.mjs`):** reguły harmonogramu IANA DST 23/25h, komunikaty PL, zgodność z tokenami UIQ.
  - **E2E CI (`tests/windows-application.mjs`, faza `idle-reminders`):** zapis ustawień `attention-settings.json`, okres `idle` i `sleep` w jednej transakcji, odróżnienie „Bezczynność” i „Uśpienie” na liście i w sumach (Historia / Raport / CSV), oraz `stop_timer_at_idle_start`. E2E nie sprawdza jeszcze banera `AttentionBanner` (wymaganie wiersza E2E w TECH-12 §5.1).
- **Runbook odbioru na Windows 11 x64 (`BLOCKED` do fizycznego wykonania):** W1–W10 z `docs/TECH-12-IDLE-AND-REMINDERS.md` §5.2 (rzeczywista 15-min bezczynność myszy/klawiatury, `Win+L` z PIN-em, sesja RDP, uśpienie S3/Modern Standby + O5a, powiadomienia Windows z pakietu MSIX i Focus Assist).

## 9. Runbook wydania i odbioru produkcyjnego (właściciel, krok po kroku)

Ten runbook prowadzi od zielonego `main` przez kandydata Store i zgłoszenie do pierwszego uruchomienia na profilu produkcyjnym i odbioru. Szczegóły zgłoszenia są w [`docs/msix-private-store.md`](msix-private-store.md) i nie są tu powtarzane. Pełna sekwencja QA T01–T26 na VM pozostaje w §7: jest uzupełnieniem, nie warunkiem rozpoczęcia pracy.

**Zasady:**
- **Nie wyłączaj Smart App Control ani innych zabezpieczeń.**
- **Agenci nie budują, nie uruchamiają i nie instalują wersji produkcyjnej.** Robi to wyłącznie właściciel.
- **Scenariusze odbioru wykonuj na danych fikcyjnych (§7.3) i na koncie odbiorczym (§9.4),** nigdy na danych prawdziwych klientów.
- Każdy wynik zapisz według §5, z polami z §7.2. Zrzuty bez danych klientów.
- Statusy: `PASS` tylko po wykonaniu i z dowodem. W przeciwnym razie `FAIL`, `BLOCKED` albo `NOT RUN`.

### 9.1 Warunki wejścia

| # | Warunek | Jak sprawdzić | Stan na 01.12.2026 |
|---|---|---|---|
| E1 | Zielony „Windows test build” na zrecenzowanym SHA `main`: joby `build`, `windows-application` i `msix-lifecycle` | GitHub → Actions → „Windows test build”, przebieg typu **push** dla tego SHA (N6, §10) | `f085a08`: [46673714445](https://github.com/maniczko/TrackerMaster/actions/runs/46673714445) |
| E2 | Wersja aplikacji `0.1.0` jest taka sama w `package.json`, `src-tauri/tauri.conf.json` i `src-tauri/Cargo.toml`; pakiet `0.1.0.0` | sprawdza `Get-AppVersion.ps1` w CI | pierwsze zgłoszenie: `0.1.0.0` |
| E3 | Decyzje właściciela: N1 z review #99 (paczka z tożsamością Store tworzona na PR) oraz plan na wypadek odrzucenia `unvirtualizedResources` (§10) | `docs/msix-private-store.md`, „Ryzyka do decyzji właściciela” | **otwarte** |
| E4 | Komputer z Windows 11 x64 i dostępem do Microsoft Store, osobiste konto Microsoft z grupy Private audience | — | do przygotowania |

### 9.2 Zbudowanie kandydata Store

> **Repozytorium jest publiczne.** Artefakty GitHub Actions, w tym niepodpisany produkcyjny `.msix` i `candidate.txt` tego kandydata, może przez 30 dni (`retention-days: 30`) pobrać każdy zalogowany użytkownik GitHub. Por. [`docs/msix-private-store.md`](msix-private-store.md), runbook zgłoszenia. Artefakt służy wyłącznie do zgłoszenia w Partner Center, **to nie jest kanał dystrybucji**:
> - nie udostępniaj linku do przebiegu ani artefaktu;
> - nie instaluj pliku z artefaktu;
> - aplikację instaluj **tylko ze Store** (§9.5).

1. GitHub → **Actions** → **TrackerMaster Store MSIX candidate** → **Run workflow**.
2. Wybierz gałąź **`main`** i podaj `package_version` = **`0.1.0.0`**.
3. Poczekaj na wynik. Workflow **odmówi** w każdym z tych przypadków:
   - „Windows test build” dla tego SHA nie jest zielony;
   - wersja jest niezgodna;
   - manifest Store różni się od testowanego;
   - frontend zawiera baner testowy.

   Odmowa jest poprawnym zachowaniem. Nie obchodź jej, tylko zgłoś przyczynę.
4. Pobierz artefakt `TrackerMaster-Store-candidate-0.1.0.0-src-<12 znaków SHA>-sha256-<16 znaków>`, rozpakuj go i porównaj:

   ```powershell
   Get-FileHash -Algorithm SHA256 .\TrackerMaster-Store-candidate-0.1.0.0-x64.msix
   ```

   - Hash ma być równy `sha256=` z `candidate.txt`.
   - `source_sha=` ma być równy SHA z E1.
   - `build_profile=production`, `data_profile=pl.tracker.personal`, `signed=no`.
5. Do protokołu zapisz: `source_sha`, `sha256`, `executable_sha256` i link do przebiegu. Plik `.msix` jest **niepodpisany**, więc nie instaluj go dwuklikiem. Podpisuje go Store.

### 9.3 Zgłoszenie w Partner Center

Wykonaj kroki 2–9 z [`docs/msix-private-store.md`](msix-private-store.md), sekcja „Runbook zgłoszenia w Partner Center”. Najważniejsze punkty kontrolne:

- **Audience:** **Private audience**, w grupie tylko osobiste MSA właściciela. **Cena:** Free.
- **Pakiet:** plik z §9.2. Niezgodność `Identity` z rezerwacją zatrzyma zgłoszenie. Wtedy **nie zmieniaj tożsamości ręcznie**, tylko zgłoś problem.
- **Restricted capabilities:** wklej wyłącznie uzasadnienie dla `runFullTrust` (odrzucone w raporcie `1e341050-8bbd-450e-a74a-f956a6b9c378` uprawnienie `unvirtualizedResources` zostało usunięte; dane przeniesiono do `%USERPROFILE%\TrackerMaster\pl.tracker.personal`).
- **Zrzuty ekranu:** wyłącznie z wersji testowej na danych fikcyjnych.
- **Wysłanie do certyfikacji:** nie deklarować przejścia certyfikacji przed potwierdzeniem Microsoftu.

### 9.4 Przed pierwszą instalacją

1. **Konto odbiorcze (zalecane).** Utwórz osobne **standardowe** konto Windows, np. „TM-Odbior”. Zaloguj się w nim do Microsoft Store tym samym osobistym MSA z grupy Private audience. Wszystkie scenariusze §9.7 wykonaj na tym koncie, na danych fikcyjnych. Na koncie, na którym będziesz pracować naprawdę, uruchom aplikację dopiero w §9.8.
2. **Jeśli osobnego konta być nie może** (dopuszczalne tylko wtedy, gdy krok 3 daje `False`): wykonaj §9.7 na koncie właściciela. Przed §9.8 zamknij aplikację (także z zasobnika) i zmień nazwę folderu `%USERPROFILE%\TrackerMaster\pl.tracker.personal` na `pl.tracker.personal.odbior-RRRRMMDD`. Dane z odbioru zostają wtedy jako dowód, a praca zaczyna się od pustej bazy. Folderu nie usuwaj.
3. **Sprawdź, czy profil produkcyjny już istnieje** na koncie, na którym instalujesz:

   ```powershell
   Test-Path "$env:USERPROFILE\TrackerMaster\pl.tracker.personal"
   Test-Path "$env:APPDATA\pl.tracker.personal"
   ```

   - oba `False` — przy pierwszym uruchomieniu powstanie nowa, pusta baza w `%USERPROFILE%\TrackerMaster\pl.tracker.personal` (oczekiwane).
   - `True` (w `%APPDATA%` lub `TrackerMaster`) — to dane wcześniejszej wersji produkcyjnej. Nowy pakiet automatycznie i bezpiecznie zmigruje bazę z `%APPDATA%` do `%USERPROFILE%\TrackerMaster\pl.tracker.personal` (z kopią w `backups/`, pozostawiając `%APPDATA%` nietknięty). Najpierw zamknij tamtą aplikację i skopiuj cały folder poza komputer/na dysk zewnętrzny. Nie uruchamiaj obu wersji naraz. W tym przypadku **konto odbiorcze z kroku 1 jest wymagane**: scenariusze §9.7 nie mogą działać na profilu z prawdziwymi danymi.
4. Profil testowy `pl.tracker.personal.testonly` (`TrackerMaster` i `AppData`) nie jest przenoszony ani czytany. Zostaw go bez zmian.

### 9.5 Instalacja ze Store

1. Microsoft Store (zalogowane MSA z grupy) → strona TrackerMaster (link z Partner Center) → **Pobierz** lub **Zainstaluj**.
2. Zapisz metadane z §7.2. Nazwa pakietu to `vatlar.TrackerMaster`:

   ```powershell
   Get-AppxPackage -Name vatlar.TrackerMaster | Select-Object Name, Version, PackageFullName, Publisher
   ```

   Oczekiwane: `Version` `0.1.0.0`, `Publisher` `CN=EBE2824B-F077-49B4-A180-73C366094CBA`. Zapisz też stan Smart App Control (tylko odczyt).
3. **R01 (opcjonalnie, osobny dzień):** inne, niezaproszone konto Microsoft nie może pobrać aplikacji, także z bezpośredniego linku.

### 9.6 Pierwsze uruchomienie na profilu produkcyjnym

1. Uruchom **TrackerMaster** z menu Start.
2. Sprawdź wynik:
   - okno się otwiera;
   - **nie ma banera „Wersja testowa”**;
   - lista klientów jest **pusta**. Jeśli widzisz dane, których się nie spodziewasz: **STOP**, to istniejący profil (§9.4 krok 3).
3. **Sprawdź, gdzie są dane (R02).** To musi się udać, zanim zaczniesz prawdziwą pracę:

   ```powershell
   Test-Path "$env:USERPROFILE\TrackerMaster\pl.tracker.personal\tracker.sqlite3"
   Get-ChildItem "$env:LOCALAPPDATA\Packages\vatlar.TrackerMaster_*\LocalCache\Roaming" -ErrorAction SilentlyContinue
   ```

   Oczekiwane: `True`, a w `LocalCache\Roaming` **nie ma** `pl.tracker.personal`. Jeśli baza jest tylko w `LocalCache`, to **R02 FAIL**: odinstalowanie usunie dane. Przerwij przed prawdziwą pracą i zgłoś problem.
4. **Kopia bazowa:** Dane i ustawienia → Kopia zapasowa → **Utwórz kopię**. Skopiuj plik z `%USERPROFILE%\TrackerMaster\pl.tracker.personal\backups` poza folder aplikacji.
5. Na **kopii** odczytaj `user_version`, poleceniem z §7.2. Oczekiwane: **15** (`LATEST_SCHEMA_VERSION` na `f085a08`).

### 9.7 Scenariusze odbioru (konto odbiorcze, dane fikcyjne z §7.3)

| ID | Scenariusz | Kroki (skrót) | Oczekiwany wynik | Odnośniki | Dowód / wynik |
|---|---|---|---|---|---|
| O1 | Timer | Utwórz K-A i K-B, projekty i zadania. Start A1 na ≥ 1 min, Stop, Start A1 → Start A2, restart aplikacji | Jeden wpis na pomiar, wspólna granica A1/A2, jeden aktywny timer, ta sama historia po restarcie | T01, T02, T07 | |
| O2 | Zasobnik i zamknięcie | Przy aktywnym A1 zamknij okno (X), przywróć je z **ikony w zasobniku**. „Zakończ aplikację” → **Anuluj**, potem Stop i zakończ. Drugi start z menu Start przy otwartej aplikacji | Timer trwa po X i po Anuluj; brak zawieszenia; drugi start przywraca to samo okno | T04, T21, T17 | |
| O3 | Skrót globalny | Ustaw skrót, użyj go przy innym oknie na pierwszym planie (np. Notatnik), restart; spróbuj skrótu zajętego przez inny program | Działa globalnie, uruchamia dokładnie jeden timer; konflikt jest czytelny, a stary skrót zostaje | T03 | |
| O4 | Uśpienie i wybudzenie | (a) Start A1, Start → Zasilanie → **Uśpij** na 1–2 min, wybudź. (b) Ponownie, na ≥ 10 min. (c) **Opcjonalnie, zalecana VM z migawką.** Na fizycznym komputerze tylko na koncie odbiorczym i dopiero po zamknięciu TrackerMaster na **wszystkich** kontach (także z zasobnika) oraz skopiowaniu ich folderów `%USERPROFILE%\TrackerMaster\pl.tracker.personal` poza katalog aplikacji, bo konta dzielą dysk. Uśpij przy aktywnym A1, a podczas snu wyłącz zasilanie (przytrzymaj przycisk), potem uruchom ponownie | (a) Krótki sen < 5 min wliczony bez pytania i bez banera. (b) Sen ≥ 5 min czeka na decyzję i nie wchodzi do sum ani do CSV/XLSX przed decyzją; „Dolicz” lub „Odrzuć” działa raz. (c) Wpis do ręcznego rozstrzygnięcia; czas snu nie jest pracą (N5) | T06, T23, #78 | |
| O5 | Bezczynność | Domyślnie próg 10 min. Przy działającym A1 nie dotykaj myszy i klawiatury przez 15 min, ekran niezablokowany. Wróć myszą. Powtórz z `Win+L` (W2, informacyjnie) | Komunikat „Powrót po bezczynności” z wyborem: **Dolicz**, **Odrzuć**, **Zatrzymaj o <godzina początku>** oraz **Później**. Licznik bez czasu oczekującego; czas wraca po „Dolicz”; suma zgodna z Raportem | TECH-12 W1, W2, AC1 | |
| O6 | Przypomnienia | (a) W godzinach pon.–pt. 9:00–17:00 (strefa raportu) używaj komputera 15 min bez timera. (b) Ustaw w aplikacji próg „Timer działa za długo” na 2 h i zostaw timer na ponad 2 h. (c) Sprawdź powiadomienie Windows z pakietu Store, potem „Nie przeszkadzać” | (a) Jedno przypomnienie, najwyżej co 30 min, brak przy nieobecności. (b) Przypomnienie po progu (domyślnie 4 h, drugie po 8 h). (c) Powiadomienie bez nazw projektów; przy „Nie przeszkadzać” wyciszone, a baner w aplikacji widoczny | TECH-12 W6, W7, W10 | |
| O7 | Autostart przy logowaniu | W aplikacji włącz autostart. Ustawienia Windows → Aplikacje → Uruchamianie: TrackerMaster włączony. Wyloguj i zaloguj się. Potem wyłącz go w Ustawieniach Windows i wróć do aplikacji. Na koniec wyłącz w aplikacji i ponownie się zaloguj | Domyślnie wyłączony. Po zalogowaniu aplikacja startuje, ale **timer nie startuje**. Wyłączenie w Ustawieniach aplikacja pokazuje i nie cofa go. Po wyłączeniu brak startu | DEV-18, PTT-40 | |
| O8 | DPI 125% i 150% | Ustawienia → System → Ekran → Skala. Sprawdź: główne okno, mini timer, Historię z wyszukiwaniem, kalendarz (dzień, 5 dni, tydzień, miesiąc), Raport, dialogi | Brak obciętych tekstów i poziomego przewijania; cele ≥ 24×24 px; zrzut na każdą skalę | UIQ-09 | |
| O9 | Narrator | Ctrl+Win+Enter. Licznik, Start/Stop, wyszukiwarka projektu, wyszukiwanie w Historii (Ctrl+F, Esc), przełącznik trybów kalendarza, menu ⋯, dialogi zamknięcia i szkicu | Nazwy i stany są ogłaszane, kolejność fokusu logiczna, Escape zwraca fokus | UIQ | |
| O10 | Kalendarz | Tryby 1 i 5 dni; przeciągnij wpis myszą i zmień jego długość; spróbuj nałożyć go na inny wpis | Filtr i data zachowane przy zmianie trybu. Nakładanie odrzucone. Suma tygodnia = Raport | DEV-37, DEV-38 | |
| O11 | Wyszukiwanie w historii | Wpis z opisem „Zażółć gęślą jaźń”; szukaj `zolc` | Wpis znaleziony; suma wyników = Raport dla tych samych wpisów | DEV-41 | |
| O12 | CSV i XLSX w polskim Excelu | Raport K-A → podgląd → eksport CSV i XLSX; otwórz oba w Excelu | CSV: 12 kolumn, polskie znaki. Teksty `=…`, `+…`, `-…`, `@…` są wyświetlane jako tekst, nie formuła. Czas > 24 h bez zawijania, brak K-B. XLSX: te same wpisy i sumy co Raport | T13, T22, T25, DEV-17 | |
| O13 | Kopia i przywrócenie | Kopia przy aktywnym timerze, Stop, przywrócenie z podglądem (Anuluj, potem Potwierdź) | Kopia bezpieczeństwa przed podmianą, dane zgodne z kopią | T14 | |
| O14 | Odinstalowanie i ponowna instalacja (R02) | Kopia (§9.6 krok 4) i zamknięcie aplikacji. Ustawienia → Aplikacje → TrackerMaster → **Odinstaluj**. Sprawdź `Test-Path "$env:USERPROFILE\TrackerMaster\pl.tracker.personal\tracker.sqlite3"`. Zainstaluj ponownie ze Store i uruchom | Po odinstalowaniu baza nadal istnieje. Po ponownej instalacji ci sami klienci, wpisy i ID, ustawienia zachowane | R02 | |
| O15 | Aktualizacja przez Store (R03) | Wymaga wersji N+1: osobny zrecenzowany PR podnoszący wersję, kandydat `x.y.z.0` (§9.2) i zgłoszenie. Przed aktualizacją zrób kopię | Dane, ustawienia i autostart zachowane. Przy nowszym schemacie aplikacja sama zapisuje kopię w `backups` | R03 | **BLOCKED** do wersji N+1 |

Scenariusze niszczące z §7.4 (T05 wymuszone zamknięcie, T18 zegar, T20 tylko do odczytu i pełny dysk) wykonuj wyłącznie na VM z migawką albo na koncie odbiorczym, **nigdy na profilu z prawdziwymi danymi**.

### 9.8 Rozpoczęcie prawdziwej pracy

1. Odbiór O1–O14 ma wynik `PASS` albo właściciel świadomie przyjął opisane odstępstwo.
2. Na koncie roboczym uruchom aplikację: pusta baza (albo folder przemianowany według §9.4 krok 2).
3. **Przed pierwszym prawdziwym wpisem** wykonaj §9.6 kroki 3–4: sprawdź ścieżkę danych i zrób kopię bazową poza folderem aplikacji.
4. Rób kopie regularnie (np. co tydzień) i **zawsze przed aktualizacją lub odinstalowaniem**, za każdym razem kopiując plik poza `%USERPROFILE%\TrackerMaster\pl.tracker.personal`. Kopie nie są szyfrowane: przechowuj je jak dane klientów.

### 9.9 Co zrobić przy błędzie

1. **Nie powtarzaj** operacji, która się nie udała. **Nie usuwaj** folderu danych. **Nie odinstalowuj** aplikacji.
2. Zabezpiecz dane:
   - jeśli aplikacja działa: Kopia zapasowa → Utwórz kopię;
   - jeśli kopia się nie udaje: zamknij aplikację (także z zasobnika) i skopiuj cały `%USERPROFILE%\TrackerMaster\pl.tracker.personal` poza katalog aplikacji.
3. Zapisz:
   - krok (ID z §9.7);
   - godzinę i strefę;
   - wersję pakietu (`Get-AppxPackage -Name vatlar.TrackerMaster`);
   - treść komunikatu;
   - zrzut ekranu bez danych klientów (zamaskuj nazwy).

   **Zgłoszenia (issues), komentarze i PR w tym repozytorium są publiczne.** Nie umieszczaj w nich:
   - danych klientów, nazw klientów, projektów ani zadań;
   - opisów wpisów;
   - bazy, kopii ani ścieżek z nazwą konta.

   Bazy i kopii nie dołączaj do zgłoszenia w żadnym kanale.
4. Typowe sytuacje:
   - **„Kopia została przywrócona…”** — zamknij aplikację i uruchom ją ponownie (zachowanie zamierzone).
   - **Starsza wersja odmawia otwarcia nowszej bazy** — nie usuwaj bazy. Zainstaluj wersję co najmniej tak nową jak ta, która zapisała bazę. Kopia sprzed migracji jest w `backups`.
   - **Wpis do ręcznego rozstrzygnięcia po awarii lub uśpieniu** — rozstrzygnij świadomie. Aplikacja niczego nie dolicza sama, to zachowanie zamierzone.
   - **Dane w `LocalCache` zamiast `%USERPROFILE%\TrackerMaster\pl.tracker.personal`** — R02 FAIL. Przerwij przed prawdziwą pracą (§9.6 krok 3).
   - **Odrzucenie przez certyfikację** — nie zmieniaj manifestu ani tożsamości ręcznie. Decyzja właściciela według §10.
5. Przywracanie: Kopia zapasowa → **Przywróć kopię** (podgląd, potem kopia bezpieczeństwa bieżących danych).

## 10. Otwarte ryzyka wydania (stan 01.12.2026)

| ID | Ryzyko | Skutek | Co z nim robimy |
|---|---|---|---|
| N10 (review #97) | Jednorazowa porażka AC3 (tryby kalendarza) w run 45943008881, próba 2, z **nieustaloną przyczyną**. Później 3/3 próby zielone na `b9008a7`, ale w innej kolejności faz. Na `c5e49fa` (run 46497213147) i `f085a08` (run 46673714445) AC3 przeszło, ale to nie wyjaśnia przyczyny | Możliwy rzadki błąd zachowania filtra lub daty po zmianie trybu | Diagnostyka `DEV37_DIAGNOSTIC` zostaje w teście na stałe. **Każde powtórzenie w CI to bloker**, naprawiany według diagnostyki, a nie przez ponowne uruchomienie. Na W11: O10 |
| Wyścig E2E `calendar-drag` (DEV-38, #79/`ee7fc88`) | [Run 46500538296](https://github.com/maniczko/TrackerMaster/actions/runs/46500538296) (`pull_request` #100 = `c5e49fa` + ten dokument), job `windows-application` 142143282420: „Timed out: excluded sleep and excluded idle: blocks shown” (`tests/windows-application.mjs:1867`, wywołanie z `:1882`). Test rozstrzyga okresy przez `invoke`, z pominięciem UI i bez odświeżenia raportu przed drugim sprawdzeniem | Fałszywa czerwień E2E (aplikacja zachowała się fail closed: bloki nieprzesuwalne, baza niezmieniona) | **Naprawione w #101** (`b65c47b`, `tests/windows-application.mjs`). Po poprawce przeszło na `b65c47b` (run [46594796975](https://github.com/maniczko/TrackerMaster/actions/runs/46594796975)), 3/3 na `#102` (run [46602078123](https://github.com/maniczko/TrackerMaster/actions/runs/46602078123)) i na `f085a08` (run [46673714445](https://github.com/maniczko/TrackerMaster/actions/runs/46673714445)). **Każde powtórzenie w CI pozostaje blokerem**, jak N10 |
| #102 N1 | Migawka `get_snapshot` zwraca 500 najnowszych wpisów zakończonych (`ORDER BY id DESC LIMIT 500`, `src-tauri/src/main.rs:291`) | Decyzja spoza głównego okna dla okresu starszego wpisu spoza 500 najnowszych odświeży kalendarz dopiero przy fokusie lub po 60 s. Brak ryzyka dla danych | Nieblokujące; odnotowane w recenzji `#102` |
| #102 N2 | Limit czasu 15 s w teście E2E `outside-decision` (w CI `#102` do 8,9 s, na `f085a08` do 4,9 s) | Zapas czasowy wyłącznie w teście CI; brak wpływu na aplikację | Nieblokujące; w razie braku zapasu w teście limit można podnieść do 30 s (< 60 s interwału) |
| #85 N3 | Arkusz XLSX „Podsumowanie” grupuje sumy projektów po **nazwie** projektu (`src/reportXlsx.ts`, `buildSummarySheet`). Dwa projekty o tej samej nazwie w eksporcie są łączone w jeden wiersz | Błędna suma na projekt w „Podsumowaniu”. Arkusz „Wpisy”, suma całkowita i baza są poprawne | Niepoprawione w wydaniu. Przy O12 porównuj sumy projektów z Raportem; przy powtarzającej się nazwie wiarygodny jest arkusz „Wpisy” |
| #85 N2 | `writeXlsxAtomically` (`src/reportXlsx.ts`) jest nieużywane. XLSX zapisuje się przez pobieranie w WebView2. Pełny dysk podczas pobierania XLSX: **NOT RUN** | Możliwy niepełny plik w Pobranych. Baza nie jest dotknięta | Przy błędzie pobierania lub uszkodzonym pliku w Excelu (O12) zwolnij miejsce i wyeksportuj ponownie |
| #96 N6 | Zapas pomiarów `perf10k` (DEV-36, DEV-41) wynosi około 2,3× na wolniejszych runnerach | Możliwa fałszywa czerwień E2E, jak #63 | Nie dotyczy aplikacji. Przy czerwieni porównaj pomiary z poprzednimi przebiegami, zanim uruchomisz ponownie. Wydajność na W11: O8, O11 |
| #79/#98 N1 | Po porzuconym błędzie zapisu przeciągnięcia zostaje szkic wpisu | Widoczny jako „Szkice (N)”. Czas się nie zmienia | Przy O10: szkic po nieudanym przeciągnięciu odrzuć świadomie albo zapisz. Otwarte |
| #63 | Jednorazowe `spawnSync powershell.exe ETIMEDOUT` w `verifySecondLaunch` → `inspectWindow` (`tests/windows-application.mjs`, limit 10 s na `windows-window.ps1`) | Fałszywa czerwień E2E na obciążonym runnerze. Na `c5e49fa` i `f085a08` nie wystąpiło | Nie dotyczy aplikacji. Ponowienie lub dłuższy limit w osobnym PR (niezrobione) |
| N5 (#78) | Okno między limitem 1,5 s a budżetem Windows na powiadomienie o uśpieniu: suspend, potem zabicie procesu lub utrata zasilania przed wybudzeniem | Uśpienie niezapisane trwale przed snem | Testy B1 są symulowane. Na fizycznym W11 sprawdzenie jest **BLOCKED/NOT RUN**: §9.7 O4c, T06/T23 |
| N6 (review #99) | Bramka kandydata `Assert-GreenTestBuild.ps1` liczy też przebiegi `pull_request`, które testują drzewo scalenia, a nie sam SHA | Kandydat z SHA bez przebiegu `push`, np. po fast-forward z pominiętym workflowem | Nie wdrożono `&event=push` w workflow Store. Do tego czasu przed §9.2 ręcznie potwierdź zielony przebieg **push** (E1) |
| N7 (review #99) | Opis PR #99 miał objąć zmiany i CI z `505300d` | Tylko dokumentacja PR | Opis podaje head `505300d` i przebieg 46448820844 (3/3); domknięcie potwierdza recenzent |
| N1 (review #99) | Każdy PR tymczasowo pakuje niepodpisaną paczkę z tożsamością Store, bez artefaktu, i ją kasuje | Odejście od reguły „na PR nie powstaje paczka Store” | **Decyzja właściciela** (E3) |
| `unvirtualizedResources` (10.6.3) | Odrzucone w raporcie Store `1e341050-8bbd-450e-a74a-f956a6b9c378` (10.6.3 Capabilities) | Wymagało przeniesienia danych poza `AppData`, żeby uniknąć utraty danych w `LocalCache` przy odinstalowaniu | Capability i `ExcludedDirectories` zostały usunięte z manifestu; dane przeniesione do `%USERPROFILE%\TrackerMaster\pl.tracker.personal` z automatyczną migracją z `%APPDATA%`. Ponowna certyfikacja i R02 na Windows 11 pozostają **BLOCKED** do przesłania i odbioru w Partner Center (§9.6, O14) |
| Wydanie ogółem | Cały odbiór Windows 11 (R01–R03, T06, T23, W1–W10, DPI, Narrator, Excel, autostart przy logowaniu) jest NOT RUN lub BLOCKED | — | **DEV-15 i QA-01 pozostają zablokowane** do wykonania §9.7 z wynikami według §5 i niezależnej recenzji |

## 11. Poza zakresem wydania (zakres zamrożony 30.11.2026)

**Do wydania wchodzi wyłącznie to, co jest w `main` na SHA z nagłówka.** Wszystko inne jest poza wydaniem, także każdy otwarty PR niewymieniony niżej. Kandydat Store powstaje tylko z `windows-msix-store.yml` uruchomionego na `main` (§9.2), nigdy z gałęzi PR.

Poniższe zmiany **nie wchodzą** do wydania i nie są objęte odbiorem. Nie budować z nich kandydata. Pozostają jako otwarte Drafty albo plany na kolejną wersję:

| Pozycja | Stan |
|---|---|
| #82 — DEV-34: nawigacja drill-down między Kalendarzem, Raportem Summary i Detailed | Draft, poza wydaniem |
| #84 — DEV-16: karty szybkiego startu ostatnich zadań | Draft, poza wydaniem |
| #88 — TECH-11: znak marki 3D, favicon SVG, weryfikacja ICO | Draft, poza wydaniem |
| #89 — DEV-23: nawigacja boczna, timer w górnym pasku, widoki katalogów | Draft, poza wydaniem |
| Import historii z Toggl (TECH-13 / DEV-40; #90 to PR A, czysty parser, scalenie blokuje O1) | poza wydaniem; PR B–D nieotwarte |
| Tryb ciemny | V1.1 (decyzja PO z 23.11.2026); nie jest kryterium odbioru |
| #75 — DEV-38: wcześniejsza wersja przeciągania w kalendarzu | Draft, **alternatywna implementacja**. W wydaniu jest DEV-38 z #79 |
| #74 — TECH-15: trwała pamięć granic dnia w raporcie (DEV-41, PR 1) | Draft, niescalony. Wyszukiwanie w wydaniu pochodzi z #77 i #80 |
| #67 — governance: audyt spójności snapshotów Notion i GitHub | Draft, tylko narzędzia i testy procesu, nie aplikacja |
| #66 — governance: README, zasady agentów, status projektu | Draft, tylko dokumentacja |
| #39 — MSIX: izolowany pakiet dla prywatnych testów Store | Draft, **wcześniejszy wariant pakowania**. W wydaniu jest `packaging/msix` z `main` (#99) |
| #19 — Quiet Precision: mini timer | Draft, zastąpiony mini timerem z `main` (#37) |
| #6 — DEV-07: konfiguracja globalnego skrótu | Draft, zastąpiony konfigurowalnym skrótem z `main` (#37) |
| #1 — natywny preflight SQLite i kopie (DEV-03/DEV-13/DEV-14) | Draft, historyczny. W wydaniu jest ochrona danych z `main` |
