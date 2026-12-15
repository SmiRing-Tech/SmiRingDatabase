import { useRef } from 'react';
import { Ban, Droplets, Image as ImageIcon, Loader2, Plus, Trash2 } from 'lucide-react';
import { PRESETS, type BackgroundEffectState } from './useBackgroundEffect';
import { isMobileDevice } from './backgroundLibrary';
import { useLocale, useT } from '../../lib/locale';

/** Panel UI. Purely presentational — all the state lives in useBackgroundEffect. */
export default function BackgroundControls({ state }: { state: BackgroundEffectState }) {
  const { supported, mode, imageId, quality, uploads, busy, error, commit, setQuality, handleUpload, handleDelete } =
    state;
  const fileInputRef = useRef<HTMLInputElement>(null);
  const t = useT();
  const locale = useLocale();

  if (!supported) {
    return (
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            <ImageIcon className="w-4 h-4 text-sky-400" />
            <div>
              <p className="text-xs font-bold text-gray-200">{t('背景エフェクト', 'Background effects')}</p>
              <p className="text-[10px] text-gray-400">{t('ぼかし / 画像で背景を差し替え', 'Blur or replace your background')}</p>
            </div>
          </div>
          <span className="text-[10px] bg-gray-800 text-gray-400 px-2 py-0.5 rounded-full border border-gray-700">
            {t('非対応', 'Not supported')}
          </span>
        </div>
      </div>
    );
  }

  const isSelected = (tile: 'off' | 'blur' | string) =>
    tile === 'off' ? mode === 'off' : tile === 'blur' ? mode === 'blur' : mode === 'image' && imageId === tile;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 pr-6">
        <ImageIcon className="w-4 h-4 text-sky-400" />
        <div className="flex-1">
          <p className="text-xs font-bold text-gray-200">{t('背景エフェクト', 'Background effects')}</p>
        </div>
        {busy && <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400" />}
        {/* Deliberately understated — most people never need to touch this.
            One small toggle, not a labeled control, tucked in the header.
            Hidden on phones: detectSegmentationQuality() always picks 'balanced'
            there and there is no lighter model to offer instead, so 'high' is
            not a real choice on this hardware — offering the toggle anyway
            would just let someone pick the one setting guaranteed to stutter. */}
        {!isMobileDevice() && (
          <button
            type="button"
            onClick={() => void setQuality(quality === 'high' ? 'balanced' : 'high')}
            disabled={busy}
            title={
              quality === 'high'
                ? t('高精細モード（クリックで標準に切り替え）', 'High-quality mode (click to switch to standard)')
                : t('標準モード（クリックで高精細に切り替え）', 'Standard mode (click to switch to high quality)')
            }
            className={`text-[9px] font-bold px-1.5 py-0.5 rounded border transition disabled:opacity-50 ${
              quality === 'high'
                ? 'border-sky-400/60 text-sky-300'
                : 'border-gray-700 text-gray-500 hover:text-gray-400'
            }`}
          >
            HD
          </button>
        )}
      </div>

      {/* なし / ぼかし / プリセット画像 / アップロード画像 / 追加、を1つの選択肢一覧に */}
      <div className="grid grid-cols-3 gap-1.5 max-h-56 overflow-y-auto pr-0.5">
        <button
          onClick={() => void commit({ mode: 'off' })}
          disabled={busy}
          title={t('なし', 'None')}
          className={`relative aspect-video rounded-lg overflow-hidden border-2 transition disabled:opacity-50 flex flex-col items-center justify-center gap-1 bg-gray-800/60 ${
            isSelected('off') ? 'border-sky-400' : 'border-transparent hover:border-gray-600'
          }`}
        >
          <Ban className="w-4 h-4 text-gray-400" />
          <span className="text-[10px] font-bold text-gray-300">{t('なし', 'None')}</span>
        </button>

        <button
          onClick={() => void commit({ mode: 'blur' })}
          disabled={busy}
          title={t('ぼかし', 'Blur')}
          className={`relative aspect-video rounded-lg overflow-hidden border-2 transition disabled:opacity-50 flex flex-col items-center justify-center gap-1 bg-gray-800/60 ${
            isSelected('blur') ? 'border-sky-400' : 'border-transparent hover:border-gray-600'
          }`}
        >
          <Droplets className="w-4 h-4 text-gray-400" />
          <span className="text-[10px] font-bold text-gray-300">{t('ぼかし', 'Blur')}</span>
        </button>

        {PRESETS.map((preset) => (
          <button
            key={preset.id}
            onClick={() => void commit({ mode: 'image', imageId: preset.id })}
            disabled={busy}
            title={locale === 'en' ? preset.labelEn : preset.label}
            className={`relative aspect-video rounded-lg overflow-hidden border-2 transition disabled:opacity-50 ${
              isSelected(preset.id) ? 'border-sky-400' : 'border-transparent hover:border-gray-600'
            }`}
          >
            <img src={preset.url} alt={locale === 'en' ? preset.labelEn : preset.label} className="w-full h-full object-cover" />
          </button>
        ))}

        {uploads.map((upload) => (
          <div
            key={upload.id}
            className={`relative aspect-video rounded-lg overflow-hidden border-2 group ${
              isSelected(upload.id) ? 'border-sky-400' : 'border-transparent hover:border-gray-600'
            }`}
          >
            <button
              onClick={() => void commit({ mode: 'image', imageId: upload.id })}
              disabled={busy}
              className="w-full h-full disabled:opacity-50"
            >
              <img src={upload.objectUrl} alt={t('背景', 'Background')} className="w-full h-full object-cover" />
            </button>
            <button
              onClick={() => void handleDelete(upload.id)}
              disabled={busy}
              title={t('削除', 'Delete')}
              className="absolute top-0.5 right-0.5 p-1 rounded-md bg-black/70 text-gray-300 opacity-0 group-hover:opacity-100 hover:text-red-400 transition disabled:opacity-50"
            >
              <Trash2 className="w-3 h-3" />
            </button>
          </div>
        ))}

        <button
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
          title={t('画像をアップロード', 'Upload an image')}
          className="aspect-video rounded-lg border-2 border-dashed border-gray-700 text-gray-500 hover:border-sky-400 hover:text-sky-300 transition flex items-center justify-center disabled:opacity-50"
        >
          <Plus className="w-4 h-4" />
        </button>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void handleUpload(file);
        }}
      />

      {error && <p className="text-[10px] text-red-400">{error}</p>}
    </div>
  );
}
