"use server";

import { ZodError } from "zod";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  updateConversation,
} from "@/lib/chat/conversations";
import { stopChat } from "@/lib/chat/run";
import { loadChatSetup } from "@/lib/chat/setup";
import { GateError } from "@/lib/gateway/errors";
import { runAction } from "@/lib/http/action-result";
import { ApiProblem } from "@/lib/http/problem";

function actionError(err: unknown): unknown {
  if (err instanceof ApiProblem) return new Error(err.code);
  if (err instanceof ZodError) return new Error("VALIDATION");
  if (err instanceof GateError) return new Error(err.code.toUpperCase());
  return err;
}

function chatAction<T>(fn: () => Promise<T>) {
  return runAction(async () => {
    try {
      return await fn();
    } catch (err) {
      throw actionError(err);
    }
  });
}

export async function loadChatSetupAction() {
  return chatAction(() => loadChatSetup());
}

export async function listConversationsAction(input?: unknown) {
  return chatAction(() => listConversations(input));
}

export async function loadConversationAction(id: string) {
  return chatAction(() => getConversation(id));
}

export async function createConversationAction(input: unknown) {
  return chatAction(() => createConversation(input));
}

export async function updateConversationAction(id: string, patch: unknown) {
  return chatAction(() => updateConversation(id, patch));
}

export async function deleteConversationAction(id: string) {
  return chatAction(async () => {
    await deleteConversation(id);
    return { id };
  });
}

export async function stopChatAction(id: string) {
  return chatAction(async () => {
    await stopChat(id);
    return { id };
  });
}
