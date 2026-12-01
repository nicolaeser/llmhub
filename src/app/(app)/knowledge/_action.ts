"use server";

import { runAction } from "@/lib/http/action-result";
import { testFeatureModel } from "@/lib/models/feature-model-test";
import {
  createKnowledge,
  deleteKnowledge,
  listKnowledgeFiles,
  loadKnowledge,
  removeKnowledgeFile,
  updateKnowledge,
} from "@/lib/rag/knowledge";

export async function loadKnowledgeAction(...args: Parameters<typeof loadKnowledge>) {
  return runAction(() => loadKnowledge(...args));
}

export async function createKnowledgeAction(...args: Parameters<typeof createKnowledge>) {
  return runAction(() => createKnowledge(...args));
}

export async function updateKnowledgeAction(...args: Parameters<typeof updateKnowledge>) {
  return runAction(() => updateKnowledge(...args));
}

export async function deleteKnowledgeAction(...args: Parameters<typeof deleteKnowledge>) {
  return runAction(() => deleteKnowledge(...args));
}

export async function listKnowledgeFilesAction(...args: Parameters<typeof listKnowledgeFiles>) {
  return runAction(() => listKnowledgeFiles(...args));
}

export async function removeKnowledgeFileAction(...args: Parameters<typeof removeKnowledgeFile>) {
  return runAction(() => removeKnowledgeFile(...args));
}

export async function testFeatureModelAction(...args: Parameters<typeof testFeatureModel>) {
  return runAction(() => testFeatureModel(...args));
}

import { createCrawlSource, previewCrawlSource, updateCrawlSource } from "@/lib/rag/crawl/console";

export async function createCrawlSourceAction(...args: Parameters<typeof createCrawlSource>) {
  return runAction(() => createCrawlSource(...args));
}

export async function updateCrawlSourceAction(...args: Parameters<typeof updateCrawlSource>) {
  return runAction(() => updateCrawlSource(...args));
}

export async function previewCrawlSourceAction(...args: Parameters<typeof previewCrawlSource>) {
  return runAction(() => previewCrawlSource(...args));
}
