export const SEARCH_KNOWLEDGE_TOOL = "search_knowledge";
export const LIST_KNOWLEDGE_BASES_TOOL = "list_knowledge_bases";
export const READ_DOCUMENT_TOOL = "read_document";
export const LIST_DOCUMENTS_TOOL = "list_documents";

export function knowledgeToolNames(allowRead: boolean): string[] {
  return [SEARCH_KNOWLEDGE_TOOL, LIST_KNOWLEDGE_BASES_TOOL, ...(allowRead ? [READ_DOCUMENT_TOOL, LIST_DOCUMENTS_TOOL] : [])];
}
