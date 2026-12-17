import type { McpConnectionAccess } from "@pwragent/shared/contracts/mcp-connections";

/**
 * What the signed-in account can reach, as the server reported it, on the
 * same two-column line as the drawer's Tools.
 *
 * Only a server's own access report fills it: PwrAgent does not guess access
 * from scopes or tools, so a server without one shows no line at all. These
 * are rights the server granted; whether PwrAgent asks before a tool runs is
 * Tool approval's business, and the closing hint says so.
 */
export function McpConnectionAccessLine(props: {
  access: McpConnectionAccess;
  disabled: boolean;
  onCheck: () => void;
}) {
  const access = props.access;
  const checkLabel = access.state === "needs_confirmation" ? "Check access" : "Check again";
  return (
    <div className="mcp-inventory-panel__line settings-mcp-row__access">
      <span className="mcp-inventory-panel__line-label">Access</span>
      <div className="mcp-inventory-panel__line-value settings-mcp-row__access-value">
        {access.state === "reported" ? (
          <>
            <span className="settings-mcp-row__access-summary">
              {access.workspaces.length === 1
                ? "1 workspace"
                : `${access.workspaces.length} workspaces`}
            </span>
            {access.workspaces.length > 0 ? (
              <ul className="settings-mcp-row__access-list">
                {access.workspaces.map((workspace) => (
                  <li className="settings-mcp-row__access-workspace" key={workspace.id}>
                    <span className="settings-mcp-row__access-name">
                      <span className="settings-mcp-row__access-title">{workspace.name}</span>
                      {workspace.role ? (
                        <span className="settings-mcp-row__access-role">{workspace.role}</span>
                      ) : null}
                      {workspace.production ? (
                        <span
                          className="settings-pathrow__chip settings-pathrow__chip--err"
                          title="The server marks this workspace as production."
                        >
                          Production
                        </span>
                      ) : null}
                      {workspace.platform ? (
                        <span
                          className="settings-pathrow__chip settings-pathrow__chip--warn"
                          title="The server marks this as its platform workspace."
                        >
                          Platform
                        </span>
                      ) : null}
                    </span>
                    <span className="settings-mcp-row__access-permissions">
                      {workspace.permissions.length > 0
                        ? workspace.permissions.join(", ")
                        : "No permissions"}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            <span className="settings-mcp-row__access-hint">
              Granted by the server to the signed-in account. Tool approval decides when PwrAgent asks before using them.
            </span>
          </>
        ) : (
          <span
            className={access.state === "failed"
              ? "settings-mcp-row__access-hint settings-mcp-row__access-hint--error"
              : "settings-mcp-row__access-hint"}
          >
            {access.state === "failed"
              ? access.message
              : "This server can report which workspaces this account can use. PwrAgent reads it when you check."}
          </span>
        )}
        <button
          type="button"
          className="mcp-inventory-panel__line-toggle"
          disabled={props.disabled}
          onClick={props.onCheck}
        >
          {checkLabel}
        </button>
      </div>
    </div>
  );
}
