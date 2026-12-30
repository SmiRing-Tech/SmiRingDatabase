-- アカウント削除（auth.users の削除）が必ず最後まで通り、
--   ・本人の個人データは消える
--   ・団体の記録（提出済みのフォーム回答・フォーム本体）は、本人との紐付けを外して残る
-- ようにする。
--
-- 削除の入口は複数ある（このアプリの DELETE /api/account/me、ryugakusai-web の退会、
-- Supabase ダッシュボード）ため、アプリごとではなくDB側で保証する。
-- R2 上のファイルはDBからは消せないので、backend/src/lib/accountFiles.ts が担当する。
--
-- 今後 Docs やスプレッドシートなど共同で使うものを追加するときは、作成者・編集者の列を
-- ON DELETE SET NULL にして、人が退会しても本体と履歴が残るようにすること。

-- ロック待ちで本番のアクセスを詰まらせない（取れなければ失敗させて再実行する）
SET lock_timeout = '5s';

-- 1. ON DELETE 指定が無く、行が1つでもあると削除全体がエラーになっていた外部キー
ALTER TABLE public.gallery
  DROP CONSTRAINT gallery_user_id_fkey,
  ADD CONSTRAINT gallery_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;

ALTER TABLE public.member_department_mappings
  DROP CONSTRAINT member_department_mappings_user_id_fkey,
  ADD CONSTRAINT member_department_mappings_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.basic_profile_info(id) ON DELETE CASCADE;

ALTER TABLE public.user_group_mappings
  DROP CONSTRAINT user_group_mappings_user_id_fkey,
  ADD CONSTRAINT user_group_mappings_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES public.basic_profile_info(id) ON DELETE CASCADE;

-- シフトは「人 ↔ タスク」の割り当てなので、人が消えたら割り当てごと消す（タスク自体は残る）
ALTER TABLE public.ryugakusai2026_shift_mapping
  DROP CONSTRAINT ryugakusai2026_shift_mapping_staff_id_fkey,
  ADD CONSTRAINT ryugakusai2026_shift_mapping_staff_id_fkey
    FOREIGN KEY (staff_id) REFERENCES public.basic_profile_info(id) ON DELETE CASCADE;

ALTER TABLE public.ryugakusai_kyushu_2026_shift_mapping
  DROP CONSTRAINT ryugakusai_kyushu_2026_shift_mapping_staff_id_fkey,
  ADD CONSTRAINT ryugakusai_kyushu_2026_shift_mapping_staff_id_fkey
    FOREIGN KEY (staff_id) REFERENCES public.basic_profile_info(id) ON DELETE CASCADE;

-- 保護者プロフィールは保護者本人のデータなので、子どもが退会しても紐付けだけ外す
ALTER TABLE public.guardian_profiles
  DROP CONSTRAINT guardian_profiles_child_id_fkey,
  ADD CONSTRAINT guardian_profiles_child_id_fkey
    FOREIGN KEY (child_id) REFERENCES public.basic_profile_info(id) ON DELETE SET NULL;

-- 2. 提出済みの回答は残し、回答者だけ空にする
-- user_id と guest_key が両方 NULL = 退会したユーザーの回答
ALTER TABLE public.form_response_mappings
  DROP CONSTRAINT form_response_mappings_respondent_check,
  ADD CONSTRAINT form_response_mappings_respondent_check
    CHECK (num_nonnulls(user_id, guest_key) <= 1),
  DROP CONSTRAINT form_responses_user_id_fkey,
  ADD CONSTRAINT form_responses_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;

COMMENT ON COLUMN public.form_response_mappings.guest_key IS
  'ログインなし回答者の識別キー（ブラウザに保存され、再入室・再訪問をまたいで同一人物として扱うためのもの）。user_id と同時には入らない。両方 NULL の行は退会したユーザーの回答。';

ALTER TABLE public.answers ALTER COLUMN user_id DROP NOT NULL;

COMMENT ON COLUMN public.answers.user_id IS 'NULL は退会したユーザーの回答。';

-- 3. 外部キーの設定だけでは片付かないデータ

-- 添付ファイルの回答か（[{ "path": ..., "name": ... }, ...] の形で保存されている）
CREATE FUNCTION public.is_file_answer(value jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT CASE WHEN jsonb_typeof(value) = 'array'
    THEN jsonb_path_exists(value, '$[*].path') ELSE false END;
$$;

CREATE FUNCTION public.handle_user_deletion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  -- 個人のデータは消す
  DELETE FROM public.form_response_mappings
    WHERE user_id = OLD.id AND status IS DISTINCT FROM 'submitted';
  DELETE FROM public.unified_search_index
    WHERE metadata->>'user_id' = OLD.id::text
       OR (source_type = 'basic_profile' AND source_id = OLD.id);
  DELETE FROM public.permission_mappings
    WHERE grantee_type = 'user' AND grantee_id = OLD.id;
  DELETE FROM public.ryugakusai2026_checkin_events WHERE user_id = OLD.id;
  DELETE FROM public.ryugakusai_kyushu_2026_checkin_events WHERE user_id = OLD.id;

  -- 他の参加者の登録情報に「紹介者」として残っている氏名とIDを消す
  UPDATE public.ryugakusai2026_participants
    SET metadata = metadata - 'referred_by'
    WHERE metadata->'referred_by'->>'user_id' = OLD.id::text;

  -- 残す回答からも、添付ファイルの情報（ファイル名と、本人のIDを含むパス）は消す
  UPDATE public.form_response_mappings
    SET content = (
      SELECT jsonb_object_agg(e.key, CASE WHEN public.is_file_answer(e.value) THEN '[]'::jsonb ELSE e.value END)
      FROM jsonb_each(content) e
    )
    WHERE user_id = OLD.id
      AND EXISTS (SELECT 1 FROM jsonb_each(content) e WHERE public.is_file_answer(e.value));

  -- 団体の記録は紐付けだけ外す（form_response_mappings.user_id は外部キーが NULL にする）
  UPDATE public.answers
    SET user_id = NULL,
        answer_data = CASE WHEN public.is_file_answer(answer_data->'value')
          THEN jsonb_set(answer_data, '{value}', '[]') ELSE answer_data END
    WHERE user_id = OLD.id;
  UPDATE public.forms SET created_by = NULL WHERE created_by = OLD.id;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION public.handle_user_deletion() FROM PUBLIC, anon, authenticated;

-- CASCADE や SET NULL より先に動かす必要があるため BEFORE にする
CREATE TRIGGER on_auth_user_deleted
  BEFORE DELETE ON auth.users
  FOR EACH ROW EXECUTE FUNCTION public.handle_user_deletion();

RESET lock_timeout;
