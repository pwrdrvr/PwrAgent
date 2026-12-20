import type { AssignedAgent } from "@pwragent/shared/assigned-agents";
import type { PersonaDirectory } from "@pwragent/shared/persona-directory";

export function projectIndex(directory: PersonaDirectory) {
  return new Map(directory.projects.map((key) => {
    const path = key.replace(/^directory:/, "");
    const name = directory.projectLabels?.[key]?.trim() || path.split(/[\\/]/).filter(Boolean).at(-1) || path;
    return [key, { name, path }];
  }));
}

export type ProjectIndex = ReturnType<typeof projectIndex>;

export function ProjectLabel({ projects, projectKey, detail }: {
  projects: ProjectIndex;
  projectKey?: string;
  detail?: boolean;
}) {
  const project = projectKey && projects.get(projectKey);
  return project
    ? <span className="tooltip-target" data-tooltip={project.path} data-tooltip-format="identifier">{project.name}</span>
    : <span>Unknown project{detail && projectKey && <> <code>{projectKey}</code></>}</span>;
}

export function runsAs(directory: PersonaDirectory, role: AssignedAgent) {
  const backend = directory.backends.find((item) => item.kind === role.defaultBackend);
  const model = backend?.launchpadOptions?.models?.find((item) => item.id === role.defaultModel);
  return [backend?.label ?? role.defaultBackend, model?.label ?? role.defaultModel, role.defaultReasoningEffort].join(" · ");
}

export function PersonaWarning({ children }: { children: React.ReactNode }) {
  return <div className="persona-warning-row">{children}</div>;
}
