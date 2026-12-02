import "server-only";
import { z } from "zod";
import prisma from "@/lib/db/prisma";
import { grantActor } from "@/lib/auth/grants";
import { requirePlatformPermission } from "@/lib/auth/guards";
import { PERMISSIONS } from "@/lib/auth/permissions";
import { roleOptions } from "@/lib/auth/roles";
import { assignUserAccess, changeUsers, inviteUser, loadUsersConsole, setUserBlocked } from "@/lib/auth/users";
import { notFound } from "@/lib/management/http";
import { serializeMember, serializeOrg, serializeProject, serializeTeam } from "@/lib/management/serialize";
import { byAlias, byId } from "@/lib/management/structure";
import { deleteNode, loadStructure, pauseNode, resumeNode, saveMember, saveProject, saveTeam } from "@/lib/tenancy/structure";
import { confirmField, defineTool, idField, listSummary, pageFields, paginate, type SystemTool } from "@/lib/mcp/system/tool-kit";
import { emailSchema, usernameSchema } from "@/schemas/auth";
import { apiPauseSchema, memberCreateSchema, memberUpdateSchema, projectCreateSchema, teamCreateSchema } from "@/schemas/management";
import type { ConsoleUser } from "@/types/users";

const NODE_KINDS = ["org", "team", "project", "member"] as const;

const search = z.string().trim().max(200).optional().describe("Case-insensitive part of the name");

function matches(needle: string | undefined, ...values: (string | null | undefined)[]): boolean {
  if (!needle) return true;
  const wanted = needle.toLowerCase();
  return values.some((value) => (value ?? "").toLowerCase().includes(wanted));
}

export const companiesTool = defineTool({
  name: "structure_list_companies",
  area: "structure",
  title: "List companies",
  description: "Companies in your scope with budget, spend, pause state, and how many departments, projects, and people they have.",
  input: z.strictObject({ search, ...pageFields }),
  permissions: ["tenancy:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const structure = await loadStructure();
    const rows = structure.orgs.filter((org) => matches(args.search, org.alias)).map((org) => serializeOrg(org, structure));
    const page = paginate(rows, args);
    return { summary: listSummary("companies", page), data: page };
  },
});

export const departmentsTool = defineTool({
  name: "structure_list_departments",
  area: "structure",
  title: "List departments",
  description: "Departments in your scope with company, budget, spend, rate limits, pause state, and person count.",
  input: z.strictObject({ org_id: z.string().trim().max(64).optional(), search, ...pageFields }),
  permissions: ["tenancy:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const structure = await loadStructure();
    const rows = structure.teams
      .filter((team) => (!args.org_id || team.orgId === args.org_id) && matches(args.search, team.alias))
      .map((team) => serializeTeam(team, structure));
    const page = paginate(rows, args);
    return { summary: listSummary("departments", page), data: page };
  },
});

export const projectsTool = defineTool({
  name: "structure_list_projects",
  area: "structure",
  title: "List projects",
  description: "Projects in your scope with company, department, owner, budget, spend, and pause state.",
  input: z.strictObject({
    org_id: z.string().trim().max(64).optional(),
    team_id: z.string().trim().max(64).optional(),
    search,
    ...pageFields,
  }),
  permissions: ["tenancy:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const structure = await loadStructure();
    const rows = structure.projects
      .filter((project) => !args.org_id || project.orgId === args.org_id)
      .filter((project) => !args.team_id || project.teamId === args.team_id)
      .filter((project) => matches(args.search, project.alias, project.owner))
      .map((project) => serializeProject(project, structure));
    const page = paginate(rows, args);
    return { summary: listSummary("projects", page), data: page };
  },
});

export const peopleTool = defineTool({
  name: "structure_list_people",
  area: "structure",
  title: "List people",
  description: "People (members) in your scope with email, company, department, budget, spend, and blocked or paused state.",
  input: z.strictObject({
    org_id: z.string().trim().max(64).optional(),
    team_id: z.string().trim().max(64).optional(),
    search: z.string().trim().max(200).optional().describe("Case-insensitive part of the name or email"),
    ...pageFields,
  }),
  permissions: ["tenancy:read"],
  readOnly: true,
  idempotent: true,
  async run(args) {
    const structure = await loadStructure();
    const rows = structure.members
      .filter((member) => !args.org_id || member.orgId === args.org_id)
      .filter((member) => !args.team_id || member.teamId === args.team_id)
      .filter((member) => matches(args.search, member.alias, member.email))
      .map((member) => serializeMember(member, structure));
    const page = paginate(rows, args);
    return { summary: listSummary("people", page), data: page };
  },
});

export const personCreateTool = defineTool({
  name: "structure_create_person",
  area: "structure",
  title: "Create a person",
  description: "Adds a person to a company and optionally a department.",
  input: memberCreateSchema,
  permissions: ["tenancy:read", "tenancy:manage"],
  readOnly: false,
  async run(body) {
    const before = new Set((await loadStructure()).members.map((row) => row.id));
    const structure = await saveMember({
      alias: body.name,
      email: body.email,
      orgId: body.org_id,
      teamId: body.team_id ?? "",
      blocked: body.blocked,
      logContent: body.log_content,
    });
    const created = structure.members.find((row) => !before.has(row.id));
    if (!created) throw notFound("member");
    const data = serializeMember(created, structure);
    return { summary: `Created person ${data.name}.`, data };
  },
});

export const personUpdateTool = defineTool({
  name: "structure_update_person",
  area: "structure",
  title: "Update a person",
  description: "Changes the fields you pass on a person; omitted fields keep their value. blocked: true refuses the person's keys.",
  input: z.strictObject({ id: idField("Person"), ...memberUpdateSchema.shape }),
  permissions: ["tenancy:read", "tenancy:manage"],
  readOnly: false,
  idempotent: true,
  async run(body) {
    const existing = byId((await loadStructure()).members, body.id, "member");
    const structure = await saveMember({
      id: existing.id,
      alias: body.name ?? existing.alias,
      email: body.email ?? existing.email,
      orgId: existing.orgId,
      teamId: body.team_id === undefined ? existing.teamId : (body.team_id ?? ""),
      blocked: body.blocked ?? existing.blocked,
      logContent: body.log_content ?? existing.logContent,
    });
    const data = serializeMember(byId(structure.members, body.id, "member"), structure);
    return { summary: `Updated person ${data.name}.`, data };
  },
});

export const departmentCreateTool = defineTool({
  name: "structure_create_department",
  area: "structure",
  title: "Create a department",
  description: "Adds a department to a company with optional request and token rate limits.",
  input: teamCreateSchema,
  permissions: ["tenancy:read", "tenancy:manage"],
  readOnly: false,
  async run(body) {
    const structure = await saveTeam({ alias: body.alias, orgId: body.org_id, rpm: body.rpm_limit, tpm: body.tpm_limit });
    const team = byAlias(
      structure.teams.filter((row) => row.orgId === body.org_id),
      body.alias,
      "team",
    );
    const data = serializeTeam(team, structure);
    return { summary: `Created department ${data.alias}.`, data };
  },
});

export const projectCreateTool = defineTool({
  name: "structure_create_project",
  area: "structure",
  title: "Create a project",
  description: "Adds a project to a company and optionally a department.",
  input: projectCreateSchema,
  permissions: ["tenancy:read", "tenancy:manage"],
  readOnly: false,
  async run(body) {
    const structure = await saveProject({ alias: body.alias, orgId: body.org_id, teamId: body.team_id ?? "", owner: body.owner });
    const project = byAlias(
      structure.projects.filter((row) => row.orgId === body.org_id),
      body.alias,
      "project",
    );
    const data = serializeProject(project, structure);
    return { summary: `Created project ${data.alias}.`, data };
  },
});

const nodeRef = { kind: z.enum(NODE_KINDS).describe("org (company), team (department), project, or member (person)"), id: idField("Node") };

export const nodePauseTool = defineTool({
  name: "structure_pause_node",
  area: "structure",
  title: "Pause a company, department, project, or person",
  description: "Pauses every key below the node for the given hours (0 means until resumed).",
  input: z.strictObject({ ...nodeRef, ...apiPauseSchema.shape }),
  permissions: ["tenancy:read", "tenancy:manage"],
  readOnly: false,
  idempotent: true,
  async run(args) {
    await pauseNode({ kind: args.kind, id: args.id, hours: args.hours });
    return { summary: `Paused ${args.kind} ${args.id}.`, data: { object: args.kind, id: args.id, paused: true } };
  },
});

export const nodeResumeTool = defineTool({
  name: "structure_resume_node",
  area: "structure",
  title: "Resume a company, department, project, or person",
  description: "Ends a pause on the node.",
  input: z.strictObject(nodeRef),
  permissions: ["tenancy:read", "tenancy:manage"],
  readOnly: false,
  idempotent: true,
  async run(args) {
    await resumeNode({ kind: args.kind, id: args.id });
    return { summary: `Resumed ${args.kind} ${args.id}.`, data: { object: args.kind, id: args.id, paused: false } };
  },
});

export const nodeDeleteTool = defineTool({
  name: "structure_delete_node",
  area: "structure",
  title: "Delete a company, department, project, or person",
  description:
    "Deletes the node. Deleting a project or person also revokes its API keys; a company must be empty first. This cannot be undone.",
  input: z.strictObject({ ...nodeRef, confirm: confirmField }),
  permissions: ["tenancy:read", "tenancy:manage"],
  readOnly: false,
  destructive: true,
  idempotent: true,
  async run(args) {
    await deleteNode({ kind: args.kind, id: args.id });
    return { summary: `Deleted ${args.kind} ${args.id}.`, data: { object: args.kind, id: args.id, deleted: true } };
  },
});

function userRecord(user: ConsoleUser) {
  return {
    object: "console_user",
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.roleName,
    role_template: user.roleTemplateKey,
    org_id: user.orgId,
    org_alias: user.orgAlias || null,
    owner: user.isOwner,
    blocked: user.blocked,
    two_factor: user.twoFactorEnabled,
    passkeys: user.passkeys,
    active_sessions: user.activeSessions,
    last_active: user.lastActive,
    managed_by: user.managedBy,
  };
}

export const usersTool = defineTool({
  name: "structure_list_users",
  area: "structure",
  title: "List console users",
  description: "Console users with role, company, blocked state, second-factor status, and last activity.",
  input: z.strictObject({
    search: z.string().trim().max(200).optional().describe("Case-insensitive part of the username or email"),
    blocked: z.boolean().optional(),
    ...pageFields,
  }),
  permissions: ["users:read"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const { users } = await loadUsersConsole();
    const rows = users
      .filter((user) => args.blocked === undefined || user.blocked === args.blocked)
      .filter((user) => matches(args.search, user.username, user.email))
      .map(userRecord);
    const page = paginate(rows, args);
    return { summary: listSummary("console users", page), data: page };
  },
});

export const userBlockTool = defineTool({
  name: "structure_block_user",
  area: "structure",
  title: "Block a console user",
  description: "Blocks a console user and ends their sessions. Their MCP and OAuth system access stops too.",
  input: z.strictObject({ id: idField("Console user"), confirm: confirmField }),
  permissions: ["users:manage"],
  platformOnly: true,
  readOnly: false,
  destructive: true,
  idempotent: true,
  async run(args) {
    await changeUsers(PERMISSIONS.USERS_MANAGE, (session) => setUserBlocked(session, args.id, true));
    return { summary: `Blocked console user ${args.id}.`, data: { object: "console_user", id: args.id, blocked: true } };
  },
});

export const userUnblockTool = defineTool({
  name: "structure_unblock_user",
  area: "structure",
  title: "Unblock a console user",
  description: "Lets a blocked console user sign in again.",
  input: z.strictObject({ id: idField("Console user") }),
  permissions: ["users:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(args) {
    await changeUsers(PERMISSIONS.USERS_MANAGE, (session) => setUserBlocked(session, args.id, false));
    return { summary: `Unblocked console user ${args.id}.`, data: { object: "console_user", id: args.id, blocked: false } };
  },
});

const userId = idField("Console user");
const roleId = idField("Role");

export const rolesTool = defineTool({
  name: "structure_list_roles",
  area: "structure",
  title: "List roles",
  description:
    "Roles a console user can have. assignable says whether this token may grant the role: only roles whose permissions all lie within this token's permissions.",
  input: z.strictObject({ ...pageFields }),
  permissions: ["users:manage"],
  platformOnly: true,
  readOnly: true,
  idempotent: true,
  async run(args) {
    const session = await requirePlatformPermission(PERMISSIONS.USERS_MANAGE);
    const roles = (await roleOptions(grantActor(session))).map((role) => ({
      object: "role",
      id: role.id,
      name: role.name,
      template: role.templateKey,
      assignable: role.assignable,
    }));
    const page = paginate(roles, args);
    return { summary: listSummary("roles", page), data: page };
  },
});

export const userCreateTool = defineTool({
  name: "structure_create_user",
  area: "structure",
  title: "Invite a console user",
  description:
    "Creates a console user with an assignable role (see structure_list_roles) and optionally a company (org_id), and emails the person an invitation link to choose their own password (valid 7 days); two-factor sign-in is set up at first sign-in. No password or link is returned. Fails with MAIL_DISABLED when email is not set up and with INVITATION_NOT_SENT when the email cannot be sent; in both cases no user is created.",
  input: z.strictObject({
    username: usernameSchema,
    email: emailSchema,
    role_id: roleId,
    org_id: z.string().trim().min(1).max(64).optional().describe("Company the user belongs to; omit for a platform user"),
  }),
  permissions: ["users:manage"],
  platformOnly: true,
  readOnly: false,
  async run(args) {
    const session = await requirePlatformPermission(PERMISSIONS.USERS_MANAGE);
    const user = await inviteUser(session, { username: args.username, email: args.email, roleId: args.role_id, orgId: args.org_id });
    return {
      summary: `Created console user ${args.username} and sent the invitation to ${args.email}.`,
      data: {
        object: "console_user",
        id: user.id,
        username: args.username,
        email: args.email,
        role_id: user.roleId,
        org_id: user.orgId,
        invitation: "sent",
      },
    };
  },
});

export const userRoleTool = defineTool({
  name: "structure_set_user_role",
  area: "structure",
  title: "Change a console user's role",
  description:
    "Gives a console user another assignable role and optionally moves them to a company (org_id) or to the platform (org_id null). Only works on users whose current permissions all lie within this token's permissions; owners and your own account are refused.",
  input: z.strictObject({
    id: userId,
    role_id: roleId,
    org_id: z.string().trim().min(1).max(64).nullable().optional().describe("Company to move the user to, null for platform; omit to keep"),
  }),
  permissions: ["users:manage"],
  platformOnly: true,
  readOnly: false,
  idempotent: true,
  async run(args) {
    const session = await requirePlatformPermission(PERMISSIONS.USERS_MANAGE);
    const target = await prisma.user.findUnique({ where: { id: args.id }, select: { id: true, orgId: true, revision: true } });
    if (!target) throw notFound("console user");
    const orgId = args.org_id === undefined ? target.orgId : args.org_id;
    await assignUserAccess(session, { userId: target.id, roleId: args.role_id, orgId: orgId ?? "", revision: target.revision });
    return {
      summary: `Console user ${target.id} now has role ${args.role_id}${orgId ? ` in company ${orgId}` : " on the platform"}.`,
      data: { object: "console_user", id: target.id, role_id: args.role_id, org_id: orgId ?? null },
    };
  },
});

export const STRUCTURE_TOOLS: readonly SystemTool[] = [
  companiesTool,
  departmentsTool,
  projectsTool,
  peopleTool,
  personCreateTool,
  personUpdateTool,
  departmentCreateTool,
  projectCreateTool,
  nodePauseTool,
  nodeResumeTool,
  nodeDeleteTool,
  usersTool,
  rolesTool,
  userCreateTool,
  userRoleTool,
  userBlockTool,
  userUnblockTool,
];
