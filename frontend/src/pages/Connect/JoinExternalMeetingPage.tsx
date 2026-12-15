import { useEffect, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { AlertTriangle, Loader2, Video } from 'lucide-react';
import { apiClient } from '../../lib/apiClient';
import { GuestAuthScope } from '../../context/AuthContext';
import CallRoomPage from './CallRoomPage';
import { LOCALE_QUERY_PARAM, parseLocale, useT } from '../../lib/locale';
import { LocaleProvider } from '../../lib/LocaleProvider';

interface InviteInfo {
  room_id: string;
  room_title: string;
}

/**
 * Public landing page for an external meeting's invite URL (/j/:token) — reachable with
 * no SmiRing Database account. Resolves the invite token to a room first (so an
 * expired/invalid link fails here with a clear message instead of inside CallRoomPage),
 * then hands off to the same CallRoomPage everyone else uses, in its anonymous mode.
 * Someone who happens to be logged in on this browser still joins as a guest: GuestAuthScope
 * hides their session from the call UI, and apiClient sends the guest LiveKit token instead
 * of the Supabase one, so the call identity (guest_*) and the API identity always match.
 */
export default function JoinExternalMeetingPage() {
  // The language lives only in the URL (/j/:token?lang=en) — nothing is stored on the device.
  const [searchParams] = useSearchParams();
  const locale = parseLocale(searchParams.get(LOCALE_QUERY_PARAM));
  return (
    <LocaleProvider locale={locale}>
      <JoinExternalMeeting />
    </LocaleProvider>
  );
}

function JoinExternalMeeting() {
  const t = useT();
  const { token } = useParams<{ token: string }>();
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!token) {
      setError(t('招待URLが不正です', 'This invite link is not valid.'));
      setLoading(false);
      return;
    }
    let isMounted = true;
    apiClient
      .get(`/api/connect/invite/${token}`)
      .then(async (res) => {
        if (!isMounted) return;
        if (!res.ok) {
          const body = await res.json().catch(() => ({}));
          setError(body.error || t('この招待URLは無効です', 'This invite link is no longer valid.'));
          return;
        }
        setInvite(await res.json());
      })
      .catch(() => {
        if (isMounted) setError(t('通信エラーが発生しました', 'A network error occurred.'));
      })
      .finally(() => {
        if (isMounted) setLoading(false);
      });
    return () => {
      isMounted = false;
    };
  }, [token, t]);

  if (loading) {
    return (
      <div className="h-dvh w-screen bg-[#0f1115] flex flex-col items-center justify-center gap-4 text-white">
        <Loader2 className="w-10 h-10 animate-spin text-sky-500" />
        <p className="font-bold text-sm text-gray-300">{t('招待URLを確認しています...', 'Checking your invite link...')}</p>
      </div>
    );
  }

  if (error || !invite || !token) {
    return (
      <div className="h-dvh w-screen bg-[#0f1115] flex flex-col items-center justify-center p-6 text-white text-center">
        <div className="w-16 h-16 rounded-3xl bg-rose-500/10 border border-rose-500/30 flex items-center justify-center mb-4">
          <AlertTriangle className="w-8 h-8 text-rose-500" />
        </div>
        <h1 className="text-2xl font-black mb-2">{t('参加できませんでした', "Couldn't join")}</h1>
        <p className="text-sm text-gray-400 mb-2 max-w-md">
          {error || t('この招待URLは無効です', 'This invite link is no longer valid.')}
        </p>
        <div className="flex items-center gap-2 text-gray-500 text-xs font-semibold mt-4">
          <Video className="w-3.5 h-3.5" />
          <span>SmiRing Connect</span>
        </div>
      </div>
    );
  }

  return (
    <GuestAuthScope>
      <CallRoomPage
        anonymousInvite={{
          token,
          roomId: invite.room_id,
          roomTitle: invite.room_title,
        }}
      />
    </GuestAuthScope>
  );
}
