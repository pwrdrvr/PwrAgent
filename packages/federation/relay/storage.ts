import { createHash, randomUUID } from "node:crypto";
import { generateFederationIdentityKeyPair, type FederationIdentityKeyPair } from "../src/federation-identity";
import type { Scope } from "./policy";

export type RelayIdentity = FederationIdentityKeyPair & { id: string };

export type Member = {
  id: string;
  key: string;
  scope: Scope;
  revoked: number;
  contained: number;
};

type Invite = { scope: Scope; expires: number };
const MAX_INVITES = 32;
const MAX_MEMBERS = 64;

export function digest(token: string): string {
  // Tokens are uniformly random 256-bit secrets. A stored hash cannot be used as a bearer.
  return createHash("sha256").update(token).digest("hex");
}

export class RelayStorage {
  constructor(private readonly storage: DurableObjectStorage) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS identity (value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS invites (hash TEXT PRIMARY KEY, scope TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS members (id TEXT PRIMARY KEY, key TEXT NOT NULL,
        scope TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, contained INTEGER NOT NULL DEFAULT 0);`);
  }

  identity(): RelayIdentity | undefined {
    const row = this.storage.sql.exec<{ value: string }>("SELECT value FROM identity").toArray()[0];
    return row ? JSON.parse(row.value) as RelayIdentity : undefined;
  }

  provisionIdentity(): RelayIdentity {
    const existing = this.identity();
    if (existing) return existing;
    const identity = { ...generateFederationIdentityKeyPair(), id: randomUUID() };
    this.storage.sql.exec("INSERT INTO identity (value) VALUES (?)", JSON.stringify(identity));
    return identity;
  }

  issue(token: string, scope: Scope, expires: number, now: number): boolean {
    return this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM invites WHERE expires <= ?", now);
      const pending = this.storage.sql.exec<{ n: number }>("SELECT count(*) n FROM invites").one().n;
      if (pending >= MAX_INVITES) return false;
      this.storage.sql.exec("INSERT INTO invites VALUES (?, ?, ?)", digest(token), scope, expires);
      return true;
    });
  }

  member(id: string): Member | undefined {
    return this.storage.sql.exec<Member>("SELECT * FROM members WHERE id = ?", id).toArray()[0];
  }

  enroll(token: string, now: number, identity: Pick<Member, "id" | "key">): Member | undefined {
    return this.storage.transactionSync(() => {
      if (this.member(identity.id)) return;
      const count = this.storage.sql.exec<{ n: number }>("SELECT count(*) n FROM members").one().n;
      if (count >= MAX_MEMBERS) return;
      const hash = digest(token);
      const invite = this.storage.sql.exec<Invite>("SELECT scope, expires FROM invites WHERE hash = ?", hash).toArray()[0];
      if (!invite || invite.expires <= now) return;
      const member = { ...identity, scope: invite.scope, revoked: 0, contained: 0 };
      this.storage.sql.exec("INSERT INTO members (id, key, scope) VALUES (?, ?, ?)",
        member.id, member.key, member.scope);
      this.storage.sql.exec("DELETE FROM invites WHERE hash = ?", hash);
      return member;
    });
  }

  revoke(id: string): boolean {
    return this.storage.sql.exec("UPDATE members SET revoked = 1 WHERE id = ? AND revoked = 0", id).rowsWritten === 1;
  }

  contain(id: string): void {
    this.storage.sql.exec("UPDATE members SET contained = 1 WHERE id = ? AND contained = 0", id);
  }

  memberships(): Array<Omit<Member, "key">> {
    return this.storage.sql.exec<Omit<Member, "key">>(
      "SELECT id, scope, revoked, contained FROM members ORDER BY id LIMIT ?", MAX_MEMBERS,
    ).toArray();
  }

  counts(): { identities: number; invites: number; members: number; bytes: number } {
    const sql = this.storage.sql;
    return {
      identities: sql.exec<{ n: number }>("SELECT count(*) n FROM identity").one().n,
      invites: sql.exec<{ n: number }>("SELECT count(*) n FROM invites").one().n,
      members: sql.exec<{ n: number }>("SELECT count(*) n FROM members").one().n,
      bytes: sql.databaseSize,
    };
  }
}
