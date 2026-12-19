import { invoke } from '@tauri-apps/api/core';
import { useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import ProjectColourPicker from './ProjectColourPicker';
import { projectColour } from './miniTimerModel';
import { pluralForm } from './plural';

type Id = number | string;
type Client = { id: Id; name: string; archived: boolean; internal?: boolean };
type Project = { id: Id; client_id: Id; name: string; archived: boolean; billable: boolean; colour?: number | null };
type Task = { id: Id; project_id: Id; name: string; archived: boolean };
type RenameState = { kind: 'client' | 'project' | 'task'; id: Id; expected: string; name: string } | null;

const same = (a: Id | undefined | null, b: Id | undefined | null) => a != null && b != null && String(a) === String(b);

type Props = {
  hidden: boolean;
  clients: Client[];
  projects: Project[];
  tasks: Task[];
  clientLabelById: Map<string, string>;
  clientId: string;
  projectId: string;
  taskId: string;
  selectedClient?: Client;
  selectedProject?: Project;
  selectedTask?: Task;
  names: { client: string; project: string; task: string };
  clientlessProject: boolean;
  newProjectColour: number | null;
  rename: RenameState;
  showArchived: boolean;
  busy: boolean;
  loaded: boolean;
  onSelectTarget: (clientId: string, projectId: string, taskId: string, openTimer?: boolean) => void;
  onNamesChange: (patch: Partial<{ client: string; project: string; task: string }>) => void;
  onClientlessChange: (value: boolean) => void;
  onNewProjectColourChange: (colour: number | null) => void;
  onRenameChange: (next: RenameState) => void;
  onShowArchivedChange: (value: boolean) => void;
  onCreate: (kind: 'client' | 'project' | 'task') => (event: FormEvent) => Promise<void>;
  execute: (action: () => Promise<unknown>, message: string) => Promise<void>;
};

export default function ProjectsView({
  hidden,
  clients,
  projects,
  tasks,
  clientLabelById,
  clientId,
  projectId,
  selectedClient,
  selectedProject,
  selectedTask,
  names,
  clientlessProject,
  newProjectColour,
  rename,
  showArchived,
  busy,
  loaded,
  onSelectTarget,
  onNamesChange,
  onClientlessChange,
  onNewProjectColourChange,
  onRenameChange,
  onShowArchivedChange,
  onCreate,
  execute,
}: Props) {
  const [filterText, setFilterText] = useState('');
  const [expandedProject, setExpandedProject] = useState<string | null>(null);
  const query = filterText.trim().toLowerCase();

  const rows = useMemo(() => {
    return projects
      .map(project => {
        const client = clients.find(c => same(c.id, project.client_id));
        const projectTasks = tasks.filter(t => same(t.project_id, project.id) && (showArchived || !t.archived));
        return { project, client, tasks: projectTasks };
      })
      .filter(({ project, client, tasks: projectTasks }) => {
        if (!showArchived && (project.archived || client?.archived)) return false;
        if (!query) return true;
        const clientName = (client ? clientLabelById.get(String(client.id)) ?? client.name : '').toLowerCase();
        const projectName = project.name.toLowerCase();
        const taskHit = projectTasks.some(t => t.name.toLowerCase().includes(query));
        return projectName.includes(query) || clientName.includes(query) || taskHit;
      })
      .sort((a, b) => {
        const arch = Number(a.project.archived || a.client?.archived) - Number(b.project.archived || b.client?.archived);
        if (arch !== 0) return arch;
        const cA = a.client?.name ?? '';
        const cB = b.client?.name ?? '';
        return cA.localeCompare(cB, 'pl') || a.project.name.localeCompare(b.project.name, 'pl');
      });
  }, [projects, clients, tasks, showArchived, query, clientLabelById]);

  return (
    <div className="projects-view" aria-label="Klienci i projekty" hidden={hidden}>
      <section className="card setup-card">
        <div className="section-top">
          <div>
            <p className="section-kicker">UPORZĄDKUJ PRACĘ</p>
            <h2>Klienci i projekty</h2>
          </div>
          <span className="count">{projects.filter(p => !p.archived).length} aktywnych projektów</span>
        </div>
        <p className="muted">Dodaj klienta i projekt — lub sam projekt bez klienta. Zadania możesz utworzyć od razu albo później.</p>
        <div className="projects-create-grid">
          {(['client', 'project', 'task'] as const).map((kind, index) => {
            const namesPL = { client: 'Klient', project: 'Projekt', task: 'Zadanie' };
            const disabled = busy || !loaded
              || (kind === 'project' && !clientlessProject && (!clientId || selectedClient?.archived))
              || (kind === 'task' && (!projectId || selectedProject?.archived || selectedClient?.archived));
            return (
              <div key={kind} className="projects-create-box">
                <form onSubmit={onCreate(kind)}>
                  <div className="form-label">
                    <span className="step">0{index + 1}</span>
                    <label htmlFor={`new-${kind}`}>{namesPL[kind]}</label>
                  </div>
                  {kind === 'project' && (
                    <label className="check-row setup-clientless">
                      <input
                        type="checkbox"
                        checked={clientlessProject}
                        disabled={busy || !loaded}
                        onChange={e => onClientlessChange(e.target.checked)}
                      />
                      <span>Bez klienta (projekt wewnętrzny)</span>
                    </label>
                  )}
                  <div className="input-row">
                    <input
                      id={`new-${kind}`}
                      value={names[kind]}
                      disabled={disabled}
                      onChange={e => onNamesChange({ [kind]: e.target.value })}
                      placeholder={kind === 'project' && clientlessProject ? 'Nazwa: projekt bez klienta' : `Nazwa: ${namesPL[kind].toLowerCase()}`}
                      maxLength={200}
                    />
                    <button type="submit" disabled={disabled || !names[kind].trim()} aria-label={`Dodaj ${namesPL[kind].toLowerCase()}`}>＋</button>
                  </div>
                  {kind === 'project' && !clientlessProject && !clientId && <small className="helper">Najpierw wybierz klienta po lewej lub zaznacz „Bez klienta”</small>}
                  {kind === 'task' && !projectId && <small className="helper">Najpierw wybierz projekt z tabeli lub z listy</small>}
                </form>
                {kind === 'project' && (
                  <details className="setup-subpanel">
                    <summary>Kolor nowego projektu (opcjonalnie)</summary>
                    <ProjectColourPicker value={newProjectColour} disabled={busy || !loaded} label="Kolor nowego projektu" onChange={onNewProjectColourChange} />
                  </details>
                )}
              </div>
            );
          })}
        </div>

        <div className="projects-selected-tools">
          <details className="setup-subpanel">
            <summary>Kolor wybranego projektu</summary>
            {selectedProject ? (
              <>
                <p className="muted">Wybrany projekt: <strong>{selectedProject.name}</strong>. „Domyślny” przywraca automatyczny kolor.</p>
                <ProjectColourPicker
                  value={selectedProject.colour ?? null}
                  defaultColour={projectColour(selectedProject.id)}
                  disabled={busy || !loaded}
                  label={`Kolor projektu ${selectedProject.name}`}
                  onChange={colour => void execute(() => invoke('set_project_colour', { projectId: Number(selectedProject.id), expected: selectedProject.colour ?? null, colour }), 'Zapisano kolor projektu.')}
                />
              </>
            ) : <p className="muted">Wybierz projekt w timerze albo kliknij „Wybierz” na liście poniżej, aby zmienić jego kolor.</p>}
          </details>
          <details className="setup-subpanel">
            <summary>Zmień nazwę wybranego elementu</summary>
            <p className="muted">Wybierz klienta, projekt lub zadanie, a następnie popraw nazwę. Historia pomiarów zostanie zachowana.</p>
            <div className="actions">
              {([
                { kind: 'client', item: selectedClient, label: 'Klient' },
                { kind: 'project', item: selectedProject, label: 'Projekt' },
                { kind: 'task', item: selectedTask, label: 'Zadanie' },
              ] as const).map(({ kind, item, label }) => (
                <button
                  type="button"
                  className="secondary"
                  key={kind}
                  disabled={busy || !loaded || !item || (kind === 'client' && !!item.internal)}
                  title={kind === 'client' && item?.internal ? 'Wbudowanej kategorii nie można zmienić.' : undefined}
                  onClick={() => item && onRenameChange({ kind, id: item.id, expected: item.name, name: item.name })}
                >{label}</button>
              ))}
            </div>
            {rename && (
              <form
                className="create-form"
                onSubmit={e => {
                  e.preventDefault();
                  void execute(async () => {
                    await invoke('rename_item', { kind: rename.kind, id: Number(rename.id), expectedName: rename.expected, name: rename.name });
                    onRenameChange(null);
                  }, 'Nazwa została zmieniona.');
                }}
              >
                <label htmlFor="rename-item">Nowa nazwa dla: {rename.expected}</label>
                <input id="rename-item" value={rename.name} maxLength={200} onChange={e => onRenameChange({ ...rename, name: e.target.value })} />
                <div className="actions">
                  <button className="secondary" type="submit" disabled={busy || !loaded || !rename.name.trim()}>Zapisz nazwę</button>
                  <button className="secondary" type="button" disabled={busy} onClick={() => onRenameChange(null)}>Anuluj</button>
                </div>
              </form>
            )}
          </details>
        </div>
      </section>

      <section className="card projects-directory" aria-label="Lista projektów">
        <div className="projects-toolbar">
          <label className="projects-search">
            <span className="sr-only">Szukaj projektu</span>
            <input
              type="search"
              value={filterText}
              onChange={e => setFilterText(e.target.value)}
              placeholder="Szukaj projektu, klienta lub zadania…"
            />
          </label>
          <label className="check-row">
            <input type="checkbox" checked={showArchived} onChange={e => onShowArchivedChange(e.target.checked)} />
            <span>Pokaż archiwum</span>
          </label>
        </div>

        {rows.length === 0 ? (
          <p className="muted">Brak projektów spełniających kryteria.</p>
        ) : (
          <div className="table-wrap projects-table">
            <table>
              <thead>
                <tr>
                  <th scope="col">Projekt</th>
                  <th scope="col">Klient</th>
                  <th scope="col">Zadania</th>
                  <th scope="col">Rozliczalny</th>
                  <th scope="col">Akcje</th>
                </tr>
              </thead>
              <tbody>
                {rows.map(({ project, client, tasks: projectTasks }) => {
                  const colour = projectColour(project.id, project.colour);
                  const isArchived = Boolean(project.archived || client?.archived);
                  const expanded = expandedProject === String(project.id);
                  const clientName = client ? (clientLabelById.get(String(client.id)) ?? client.name) : '—';
                  return (
                    <tr key={String(project.id)} data-project-id={project.id} data-archived={isArchived || undefined}>
                      <td>
                        <div className="project-row-name">
                          <span className="project-swatch-inline" data-project-colour={colour} aria-hidden="true" />
                          <strong>{project.name}</strong>
                          {project.archived && <span className="count">Archiwum</span>}
                        </div>
                      </td>
                      <td>
                        <div className="project-row-client">
                          <span>{clientName}</span>
                          {client?.internal && <span className="count">Wewnętrzny</span>}
                          {client?.archived && <span className="count">Archiwum</span>}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="secondary compact"
                          aria-expanded={expanded}
                          onClick={() => setExpandedProject(expanded ? null : String(project.id))}
                        >
                          {projectTasks.length === 0 ? 'Brak zadań' : `${projectTasks.length} ${pluralForm(projectTasks.length, 'zadanie', 'zadania', 'zadań')}`}
                        </button>
                        {expanded && (
                          <div className="project-row-details">
                            {projectTasks.length > 0 && (
                              <ul className="project-task-chips">
                                {projectTasks.map(task => (
                                  <li key={String(task.id)}>
                                    <span>{task.name}{task.archived ? ' (archiwum)' : ''}</span>
                                    <button
                                      type="button"
                                      className="secondary compact"
                                      disabled={busy || !loaded}
                                      onClick={() => onSelectTarget(String(project.client_id), String(project.id), String(task.id), true)}
                                    >Mierz</button>
                                  </li>
                                ))}
                              </ul>
                            )}
                            <ProjectColourPicker
                              value={project.colour ?? null}
                              defaultColour={projectColour(project.id)}
                              disabled={busy || !loaded}
                              label={`Szybki kolor: ${project.name}`}
                              onChange={nextColour => void execute(() => invoke('set_project_colour', { projectId: Number(project.id), expected: project.colour ?? null, colour: nextColour }), 'Zapisano kolor projektu.')}
                            />
                          </div>
                        )}
                      </td>
                      <td>
                        <label className="check-target">
                          <input
                            type="checkbox"
                            aria-label={`Rozliczalny domyślnie: ${project.name}`}
                            checked={project.billable}
                            disabled={busy || !loaded}
                            onChange={e => void execute(() => invoke('set_project_billable', { projectId: Number(project.id), expected: project.billable, billable: e.target.checked }), 'Zapisano domyślną rozliczalność projektu.')}
                          />
                        </label>
                      </td>
                      <td>
                        <div className="project-row-actions">
                          <button
                            type="button"
                            className="secondary compact"
                            disabled={busy || !loaded || isArchived}
                            onClick={() => onSelectTarget(String(project.client_id), String(project.id), '', true)}
                          >Mierz</button>
                          <button
                            type="button"
                            className="secondary compact"
                            disabled={busy || !loaded}
                            onClick={() => {
                              onSelectTarget(String(project.client_id), String(project.id), '', false);
                              window.setTimeout(() => document.getElementById('new-task')?.focus(), 0);
                            }}
                          >+ Zadanie</button>
                          <button
                            type="button"
                            className="secondary compact"
                            disabled={busy || !loaded}
                            onClick={() => void execute(async () => {
                              await invoke('archive_project', { projectId: Number(project.id), archived: !project.archived });
                            }, project.archived ? 'Projekt przywrócony.' : 'Projekt przeniesiony do archiwum; historia pozostaje dostępna.')}
                          >{project.archived ? 'Przywróć' : 'Archiwizuj'}</button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
