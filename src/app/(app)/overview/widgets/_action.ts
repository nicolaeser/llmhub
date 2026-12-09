"use server";

import { runAction } from "@/lib/http/action-result";
import {
  createEmbedWidget,
  deleteEmbedWidget,
  loadEmbedWidgets,
  rotateEmbedWidget,
  setEmbedWidgetEnabled,
  updateEmbedWidget,
} from "@/lib/embed/widgets";

export async function loadEmbedWidgetsAction() {
  return runAction(() => loadEmbedWidgets());
}

export async function createEmbedWidgetAction(input: unknown) {
  return runAction(() => createEmbedWidget(input));
}

export async function updateEmbedWidgetAction(input: unknown) {
  return runAction(() => updateEmbedWidget(input));
}

export async function rotateEmbedWidgetAction(input: unknown) {
  return runAction(() => rotateEmbedWidget(input));
}

export async function setEmbedWidgetEnabledAction(input: unknown) {
  return runAction(() => setEmbedWidgetEnabled(input));
}

export async function deleteEmbedWidgetAction(input: unknown) {
  return runAction(() => deleteEmbedWidget(input));
}
