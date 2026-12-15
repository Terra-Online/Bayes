export interface CommentAttachment {
  spoiler: boolean;
}

export interface StoredImage {
  filePath: string;
  mimeType: string;
  sizeBytes: number;
}

export type AttachmentChange = (CommentAttachment & { image?: StoredImage }) | null;
