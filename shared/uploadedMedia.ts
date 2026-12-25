/** Metadata returned after ingesting a media file into the content store. */
export interface UploadedMedia {
  hash: string;
  ext: string;
  name: string;
  /** Absolute path in the local content store (legacy migration callers) */
  path?: string;
  /** /@media/<hash> */
  url: string;
  bytes: number;
  /** The library already had the same content */
  deduped?: boolean;
  /** Two tiers (video only): original hash + small-variant hash (null while transcoding) */
  tiers?: { original: string; small: string | null };
  /** State of the small variant: pending / ready / failed / none */
  smallState?: string;
}
