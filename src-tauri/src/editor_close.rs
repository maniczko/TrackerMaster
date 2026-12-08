use serde::Serialize;
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use crate::Cmd;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum CloseAction {
    Hide,
    Quit,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
struct CloseRequest {
    id: u32,
    action: CloseAction,
}

#[derive(Default)]
struct Guard {
    editor_open: bool,
    sequence: u32,
    waiting: Option<CloseRequest>,
}

#[derive(Default)]
pub(super) struct EditorClose(Mutex<Guard>);

/// `true` = the close is held (the caller must not hide or quit).
///
/// Fail closed for `Quit` (PR #78 N2): when the guard cannot be read (poisoned lock) or the
/// form cannot be asked (emit fails), quitting would drop an unsaved calendar form, so the
/// quit is held, as on `main`. `Hide` keeps the process and the form alive, so it may proceed.
pub(super) fn intercept<R: Runtime>(app: &AppHandle<R>, action: CloseAction) -> bool {
    let state = app.state::<EditorClose>();
    decide(&state, action, |request| {
        if matches!(request.action, CloseAction::Quit) {
            #[cfg(desktop)]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        app.emit_to("main", "entry-editor-close", request).is_ok()
    })
}

fn decide(close: &EditorClose, action: CloseAction, ask: impl FnOnce(CloseRequest) -> bool) -> bool {
    let hold_on_failure = matches!(action, CloseAction::Quit);
    let Ok(mut guard) = close.0.lock() else {
        return hold_on_failure;
    };
    if !guard.editor_open {
        guard.waiting = None;
        return false;
    }
    if guard.waiting.is_some() {
        return true;
    }
    guard.sequence = guard.sequence.wrapping_add(1);
    let request = CloseRequest {
        id: guard.sequence,
        action,
    };
    if ask(request) {
        guard.waiting = Some(request);
        true
    } else {
        guard.waiting = None;
        hold_on_failure
    }
}

#[tauri::command]
pub(super) fn set_entry_editor_guard(state: State<'_, EditorClose>, open: bool) -> Cmd<()> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "Nie można ustalić stanu formularza.")?;
    if !guard.editor_open && open {
        guard.waiting = None;
    }
    guard.editor_open = open;
    Ok(())
}

#[tauri::command]
pub(super) fn resolve_entry_editor_close(
    app: AppHandle,
    state: State<'_, EditorClose>,
    request_id: u32,
    proceed: bool,
) -> Cmd<()> {
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "Nie można ustalić stanu formularza.")?;
    let request = guard
        .waiting
        .filter(|request| request.id == request_id)
        .ok_or("Żądanie zamknięcia jest nieaktualne.")?;
    guard.waiting = None;
    if !proceed {
        return Ok(());
    }
    guard.editor_open = false;
    drop(guard);
    #[cfg(desktop)]
    match request.action {
        CloseAction::Hide => app
            .get_webview_window("main")
            .ok_or("Brak głównego okna.")?
            .hide()
            .map_err(|error| error.to_string()),
        CloseAction::Quit => {
            crate::request_quit(&app);
            Ok(())
        }
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, request);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tauri::test::{mock_app, MockRuntime};

    fn app() -> tauri::App<MockRuntime> {
        let app = mock_app();
        app.manage(EditorClose::default());
        app
    }

    fn waiting(app: &tauri::App<MockRuntime>) -> Option<CloseRequest> {
        app.state::<EditorClose>().0.lock().unwrap().waiting
    }

    // N1: through the real intercept and the real set_entry_editor_guard command.
    #[test]
    fn open_form_holds_hide_and_quit_until_resolved_and_a_closed_form_lets_them_through() {
        let app = app();
        let handle = app.handle();
        // No form: nothing is held and nothing waits.
        assert!(!intercept(handle, CloseAction::Hide));
        assert!(!intercept(handle, CloseAction::Quit));
        assert_eq!(waiting(&app), None);
        // Open form: the first close is held and asks the form once.
        set_entry_editor_guard(app.state(), true).unwrap();
        assert!(intercept(handle, CloseAction::Quit));
        let first = waiting(&app).expect("the form was asked");
        assert_eq!(first.action, CloseAction::Quit);
        // A second close while the question is open is held without a new request.
        assert!(intercept(handle, CloseAction::Hide));
        assert_eq!(waiting(&app), Some(first));
        // The form closes itself (saved or discarded): the stale request is dropped and the
        // next close goes through.
        set_entry_editor_guard(app.state(), false).unwrap();
        assert!(!intercept(handle, CloseAction::Quit));
        assert_eq!(waiting(&app), None);
        // Reopening starts clean: a new request with a new id.
        set_entry_editor_guard(app.state(), true).unwrap();
        assert!(intercept(handle, CloseAction::Hide));
        let second = waiting(&app).unwrap();
        assert_eq!(second.action, CloseAction::Hide);
        assert_ne!(second.id, first.id);
    }

    // N2: a poisoned guard never lets Quit drop an unsaved form; Hide keeps the form alive.
    #[test]
    fn poisoned_guard_holds_quit_and_lets_hide_through() {
        let app = app();
        set_entry_editor_guard(app.state(), true).unwrap();
        let state: &EditorClose = app.state::<EditorClose>().inner();
        std::thread::scope(|scope| {
            let _ = scope.spawn(|| {
                let _guard = state.0.lock().unwrap();
                panic!("poison the editor guard");
            }).join();
        });
        assert!(state.0.is_poisoned());
        assert!(intercept(app.handle(), CloseAction::Quit), "Quit is held");
        assert!(!intercept(app.handle(), CloseAction::Hide));
        assert!(set_entry_editor_guard(app.state(), false).is_err());
    }

    // N2: when the form cannot be asked, Quit is held and nothing waits, so the next close
    // asks again; Hide proceeds.
    #[test]
    fn failed_question_holds_quit_without_a_stale_request() {
        let close = EditorClose::default();
        close.0.lock().unwrap().editor_open = true;
        assert!(decide(&close, CloseAction::Quit, |_| false));
        assert_eq!(close.0.lock().unwrap().waiting, None);
        assert!(!decide(&close, CloseAction::Hide, |_| false));
        assert_eq!(close.0.lock().unwrap().waiting, None);
        let mut asked = None;
        assert!(decide(&close, CloseAction::Quit, |request| { asked = Some(request); true }));
        assert_eq!(close.0.lock().unwrap().waiting, asked);
    }
}
