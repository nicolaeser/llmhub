import "server-only";
import db, { type Queryable } from "@/lib/db/prisma";

export class SetupRequiredError extends Error {
  readonly code = "SETUP_REQUIRED";
  constructor() {
    super("SETUP_REQUIRED");
    this.name = "SetupRequiredError";
  }
}

export class SetupAlreadyCompleteError extends Error {
  constructor() {
    super("SETUP_ALREADY_COMPLETE");
    this.name = "SetupAlreadyCompleteError";
  }
}

export async function operatorCount(q: Queryable = db): Promise<number> {
  const { users } = await q.orm.public.User.aggregate((aggregate) => ({ users: aggregate.count() }));
  return users;
}

export async function refuseIfNoOperators(): Promise<void> {
  if ((await operatorCount()) === 0) throw new SetupRequiredError();
}
