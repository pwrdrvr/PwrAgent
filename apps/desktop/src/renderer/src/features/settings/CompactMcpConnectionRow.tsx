import type { ReactNode } from "react";

/**
 * A built-in connection nobody has set up: one line with its name, what it
 * is, and the actions that start setup. Sandboxer and GitHub share it so the
 * two read as the same kind of row.
 */
export function CompactMcpConnectionRow(props: {
  /** Additional classes on the row article (e.g. `settings-mcp-row--add`). */
  className?: string;
  /** Lets Settings find the row to bring it into view. */
  connectionId?: string;
  /** A line under the row, such as why a sign-in failed. */
  error?: string;
  /** Optional leading icon badge, aligned with installed rows. */
  icon?: ReactNode;
  name: string;
  meta: ReactNode;
  children: ReactNode;
}) {
  const rowClass = [
    "settings-mcp-row",
    "settings-mcp-row--managed",
    props.icon ? "settings-mcp-row--icons" : "",
    props.className ?? "",
  ].filter(Boolean).join(" ");
  return (
    <article
      className={rowClass}
      data-connection-id={props.connectionId}
    >
      <div className="settings-mcp-row__main">
        <span className="settings-mcp-row__toggle settings-mcp-row__toggle--static">
          {props.icon}
          <span className="settings-mcp-row__name">{props.name}</span>
          <span className="settings-mcp-row__meta">{props.meta}</span>
        </span>
        <div className="settings-mcp-row__actions">{props.children}</div>
      </div>
      {props.error ? (
        <p className="settings-mcp-row__error settings-mcp-row__error--sign-in" role="alert">
          {props.error}
        </p>
      ) : null}
    </article>
  );
}
