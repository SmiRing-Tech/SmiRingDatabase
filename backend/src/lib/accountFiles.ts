import { DeleteObjectsCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';
import { r2, BUCKET_NAME } from './r2';
import { supabase } from './supabase';

const FORM_ATTACHMENTS_PREFIX = 'form_attachments/';
const DELETE_BATCH_SIZE = 1000; // DeleteObjects の1回あたりの上限

async function listKeys(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const response = await r2.send(
      new ListObjectsV2Command({ Bucket: BUCKET_NAME, Prefix: prefix, ContinuationToken: continuationToken }),
    );
    for (const object of response.Contents ?? []) {
      if (object.Key) keys.push(object.Key);
    }
    continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

/**
 * ユーザー本人がアップロードした R2 上のファイルをすべて列挙する。
 * gallery の行は退会と同時に消えるので、アカウントを削除する「前」に呼ぶこと。
 */
export async function listAccountFiles(userId: string): Promise<string[]> {
  const [large, thumbnails, backgrounds, attachments, gallery] = await Promise.all([
    listKeys(`gallery/large/${userId}/`),
    listKeys(`gallery/thumbnails/${userId}/`),
    listKeys(`connect/backgrounds/${userId}/`),
    // form_attachments/{formId}/{userId}/{file} — 途中にユーザーIDが入るので全体から絞り込む
    listKeys(FORM_ATTACHMENTS_PREFIX),
    supabase.from('gallery').select('storage_path, thumbnail_path').eq('user_id', userId),
  ]);
  if (gallery.error) throw gallery.error;

  return [
    ...new Set([
      ...large,
      ...thumbnails,
      ...backgrounds,
      ...attachments.filter((key) => key.split('/')[2] === userId),
      // 古い写真には上記のフォルダ規則に沿わないパスのものがある
      ...gallery.data.flatMap((g) => [g.storage_path, g.thumbnail_path]).filter((key): key is string => !!key),
    ]),
  ];
}

/** ファイルを削除し、削除できなかったキーを返す（例外は投げない）。 */
export async function deleteFiles(keys: string[]): Promise<string[]> {
  const failed: string[] = [];
  for (let i = 0; i < keys.length; i += DELETE_BATCH_SIZE) {
    const batch = keys.slice(i, i + DELETE_BATCH_SIZE);
    try {
      const result = await r2.send(
        new DeleteObjectsCommand({ Bucket: BUCKET_NAME, Delete: { Objects: batch.map((Key) => ({ Key })) } }),
      );
      for (const error of result.Errors ?? []) {
        if (error.Key) failed.push(error.Key);
      }
    } catch (error) {
      console.error('[Account] R2 delete failed:', error);
      failed.push(...batch);
    }
  }
  return failed;
}
