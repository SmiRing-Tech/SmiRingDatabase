import { createBrowserRouter, RouterProvider, Navigate, useLocation } from 'react-router-dom';
import BackgroundBlurLabPage from './pages/Dev/BackgroundBlurLabPage';
import MatteEdgeLabPage from './pages/Dev/MatteEdgeLabPage';
import TemporalLayerLabPage from './pages/Dev/TemporalLayerLabPage';
import ScreenShareLabPage from './pages/Dev/ScreenShareLabPage';
import ConnectCheckPage from './pages/Dev/ConnectCheckPage';
import NoiseCancelLabPage from './pages/Dev/NoiseCancelLabPage';
import AudioGainLabPage from './pages/Dev/AudioGainLabPage';
import { useEffect } from 'react';
import type { PermissionAction } from './context/AuthContext';

// ページのインポート
import SignInPage from './pages/SignIn/SignInPage';
import SignUpPage from './pages/SignIn/SignUpPage';
import ForgotPasswordPage from './pages/SignIn/ForgotPasswordPage';
import ResetPasswordPage from './pages/SignIn/ResetPasswordPage';
import HomePage from './pages/Home/HomePage';
import MainLayout from './components/layout/MainLayout';
import ExternalLayout from './components/layout/ExternalLayout';
import WelcomePage from './pages/Welcome/WelcomePage';
import ProfilePage from './pages/Profile/ProfilePage';
import MembersPage from './pages/Members/MembersPage';
import GalleryPage from './pages/Gallery/GalleryPage';
import EventsPage from './pages/Events/EventsPage';
import StudyInfoPage from './pages/StudyInfo/StudyInfoPage';
import SurveyPage from './pages/Survey/SurveyPage';
import FormEditorPage from './pages/Form/FormEditor/FormEditorPage';
import FormListPage from './pages/Form/FormList/FormListPage';
import FormAnswerPage from './pages/Form/Answer/FormAnswerPage';
import PublicFormPage from './pages/Form/Answer/PublicFormPage';
import FeedbackPage from './pages/Form/Answer/FeedbackPage';
import FormResponseDetailPage from './pages/Form/Response/FormResponseDetailPage';
import SearchPage from './pages/Search/SearchPage';
import ChatPage from './pages/Search/ChatPage';
import AppsPage from './pages/Apps/AppsPage';
import SmiRingConnectPage from './pages/Connect/SmiRingConnectPage';
import CallRoomPage from './pages/Connect/CallRoomPage';
import JoinExternalMeetingPage from './pages/Connect/JoinExternalMeetingPage';
import RecordingsListPage from './pages/Connect/RecordingsListPage';
import RecordingPlayerPage from './pages/Connect/RecordingPlayerPage';
import ManagementConsolePage from './pages/Management/ManagementConsolePage';
import EventManagementPage from './pages/Management/EventManagement/EventManagementPage';
import OnboardingPage from './pages/Onboarding/OnboardingPage';
import ApplyMemberPage from './pages/Apply/ApplyMemberPage';
import { FeedbackProvider } from './context/FeedbackContext';
import FeedbackSystem from './components/ui/FeedbackSystem';
import { AuthProvider, useAuth } from './context/AuthContext';
import LoadingScreen, { AuthErrorScreen } from './components/ui/LoadingScreen';
import { useIsInternal } from './hooks/useIsInternal';
import { apiClient } from './lib/apiClient';

// ==========================================
// ログイン判定ガード (Flutterの redirect 処理に相当)
// ==========================================
const ProtectedRoute = ({ children }: { children: React.ReactNode }) => {
  const { session, isLoading } = useAuth();
  const location = useLocation();

  // タイムゾーン同期ロジック (セッションがある時だけ動かす)
  useEffect(() => {
    if (session) {
      const syncTimezone = async () => {
        try {
          const browserTZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
          
          // apiClient を使って自動認証＆エラー復旧
          const response = await apiClient.get('/api/basic_profile_info/me');
          
          if (response.ok) {
            const profile = await response.json();
            if (profile.timezone !== browserTZ) {
              await apiClient.patch('/api/basic_profile_info/me', { timezone: browserTZ });
              console.log(`[Timezone Sync] Updated to ${browserTZ}`);
            }
          }
        } catch (error) {
          console.warn('[Timezone Sync] Failed:', error);
        }
      };
      
      const timer = setTimeout(syncTimezone, 2000);
      return () => clearTimeout(timer);
    }
  }, [session]);

  // セッション確認中はローディングを表示する
  if (isLoading) return <LoadingScreen />;

  // 未ログインならWelcome画面へ (元のパスを state に引き渡す)
  if (!session) {
    return <Navigate to="/" state={{ from: location }} replace />;
  }

  return <>{children}</>;
};

// ==========================================
// 権限ベースのルートガード
// 外側の ProtectedRoute（セッションチェック）の内側で使う想定
// ==========================================
const RequirePermission = ({
  resource,
  action,
  children,
}: {
  resource: string;
  action: PermissionAction;
  children: React.ReactNode;
}) => {
  const { hasPermission, isPermissionsReady, isLoading } = useAuth();
  const isInternal = useIsInternal();

  // 権限が判明する前にリダイレクトすると、リロード時に元のページを見失う
  if (isLoading || !isPermissionsReady) return <LoadingScreen />;
  if (!hasPermission(resource, action)) {
    return <Navigate to={isInternal ? "/home" : "/events"} replace />;
  }

  return <>{children}</>;
};

// ==========================================
// ロールベースのルートガード（内部メンバー専用）
// ==========================================
const RequireInternalRole = ({ children }: { children: React.ReactNode }) => {
  const { isPermissionsReady, isLoading } = useAuth();
  const isInternal = useIsInternal();

  // ロールが判明する前にリダイレクトすると、リロード時に元のページを見失う
  if (isLoading || !isPermissionsReady) return <LoadingScreen />;

  if (!isInternal) {
    return <Navigate to="/events" replace />;
  }

  return <>{children}</>;
};

// ==========================================
// ロールベースのルートガード（外部メンバー専用）
// ==========================================
const RequireExternalRole = ({ children }: { children: React.ReactNode }) => {
  const { isPermissionsReady, isLoading } = useAuth();
  const isInternal = useIsInternal();

  // ロールが判明する前にリダイレクトすると、リロード時に元のページを見失う
  if (isLoading || !isPermissionsReady) return <LoadingScreen />;

  if (isInternal) {
    return <Navigate to="/home" replace />;
  }

  return <>{children}</>;
};

// ==========================================
// オンボーディング未完了なら強制的に /onboarding へ誘導するガード
// ==========================================
const RequireOnboarding = ({ children }: { children: React.ReactNode }) => {
  const { isLoading, isPermissionsReady, onboardingCompleted } = useAuth();

  if (isLoading || !isPermissionsReady) return <LoadingScreen />;
  if (!onboardingCompleted) {
    return <Navigate to="/onboarding" replace />;
  }

  return <>{children}</>;
};

// ==========================================
// レイアウトの出し分け（内部メンバー / 外部メンバー）
// ==========================================
const AppShell = () => {
  const { isLoading, isPermissionsReady, permissionsError, refreshPermissions } = useAuth();
  const isInternal = useIsInternal();

  // 権限取得に失敗して判定材料が無い場合は、リダイレクトせず再試行を促す
  // （空のロールで判定すると内部メンバーでも外部メンバー用ページに飛ばされてしまう）
  if (permissionsError) return <AuthErrorScreen onRetry={() => { refreshPermissions(); }} />;
  if (isLoading || !isPermissionsReady) return <LoadingScreen />;

  return isInternal ? <MainLayout /> : <ExternalLayout />;
};

// ==========================================
// ルーターの設定 (Flutter前のに相当)
// ==========================================
const router = createBrowserRouter([
  // 0. 計測ページ。背景エフェクトの計測は本番でも公開（ログイン不要）：自分のカメラを使うだけで
  //    サーバーには一切アクセスしないため、誰が開いても問題ない。遅いPCの持ち主にその場で開いて
  //    もらえるように。音量計測も同じ理由で公開（自分のマイクと自サイトのモデルファイルしか使わない）。
  //    ノイズキャンセルの方は開発時のみ。
  { path: '/dev/blur-lab', element: <BackgroundBlurLabPage /> },
  // マスク境界（切り抜きのガタつき）の調整ラボ：同じくカメラだけを使うので公開。
  { path: '/dev/matte-lab', element: <MatteEdgeLabPage /> },
  { path: '/dev/audio-gain-lab', element: <AudioGainLabPage /> },
  // 時間レイヤー実験：通常の Connect トークンを発行するのでログインが必要（未ログインならページ上でそう表示）。
  { path: '/dev/temporal-lab', element: <TemporalLayerLabPage /> },
  // 画面共有の計測：PCの中だけで送受信するのでサーバーもログインも不要。遅いPCの持ち主に送れるよう公開。
  { path: '/dev/share-lab', element: <ScreenShareLabPage /> },
  // 映像チェック（背景エフェクトありで映像が相手に届くか、原因の切り分け）：PCの中だけで送受信するので公開。
  //   数値の結果はログインしていればテレメトリ(room=connect-check)にも記録される。
  { path: '/dev/connect-check', element: <ConnectCheckPage /> },
  ...(import.meta.env.DEV ? [{ path: '/dev/noise-cancel-lab', element: <NoiseCancelLabPage /> }] : []),

  // 1. 公開ルート
  { path: '/', element: <WelcomePage /> },
  { path: '/sign-in', element: <SignInPage /> },
  { path: '/sign-up', element: <SignUpPage /> },
  { path: '/forgot-password', element: <ForgotPasswordPage /> },
  { path: '/reset-password', element: <ResetPasswordPage /> },

  // 1-2. 招待URL経由の外部ミーティング参加（DBアカウント不要・完全公開・レイアウト無し）
  { path: '/j/:token', element: <JoinExternalMeetingPage /> },

  // 1-3. 共有用フォームURL（ログイン不要。公開フォームならログインせずに回答できる・レイアウト無し）
  { path: '/f/:id', element: <PublicFormPage /> },

  // 2. オンボーディング（ログイン必須・レイアウト無し）
  {
    path: '/onboarding',
    element: (
      <ProtectedRoute>
        <OnboardingPage />
      </ProtectedRoute>
    ),
  },

  // 2-2. メンバー申請（ログイン必須・レイアウト無し・ナビゲーションには一切表示しない）
  {
    path: '/apply-member',
    element: (
      <ProtectedRoute>
        <ApplyMemberPage />
      </ProtectedRoute>
    ),
  },

  // 2-3. 通話専用画面（ログイン必須・レイアウト無し・別タブで全画面起動）
  // 内部/外部どちらのメンバーも参加できる（固定ミーティングの作成のみ内部限定）
  {
    path: '/connect/call/:roomId',
    element: (
      <ProtectedRoute>
        <CallRoomPage />
      </ProtectedRoute>
    ),
  },

  // 3. ログイン必須ルート (内部/外部メンバーでレイアウトを出し分ける = ShellRoute相当)
  {
    element: (
      <ProtectedRoute>
        <RequireOnboarding>
          <AppShell />
        </RequireOnboarding>
      </ProtectedRoute>
    ),
    children: [
      { path: '/home', element: <RequireInternalRole><HomePage /></RequireInternalRole> },
      { path: '/profile', element: <ProfilePage /> },
      { path: '/members', element: <RequireInternalRole><MembersPage /></RequireInternalRole> },
      { path: '/members/:id', element: <ProfilePage /> },
      { path: '/gallery', element: <RequireInternalRole><GalleryPage /></RequireInternalRole> },
      { path: '/events', element: <RequireExternalRole><EventsPage /></RequireExternalRole> },
      { path: '/study-info', element: <RequireExternalRole><StudyInfoPage /></RequireExternalRole> },
      { path: '/survey', element: <RequireExternalRole><SurveyPage /></RequireExternalRole> },
      { path: '/form-list', element: <RequireInternalRole><FormListPage /></RequireInternalRole> },
      { path: '/form-editor/:id', element: <RequireInternalRole><FormEditorPage /></RequireInternalRole> },
      { path: '/form-preview/:id', element: <RequireInternalRole><FormAnswerPage /></RequireInternalRole> },
      { path: '/form-answer/:id', element: <FormAnswerPage /> },
      { path: '/feedback', element: <FeedbackPage /> },
      { path: '/form-responses/:responseId', element: <RequireInternalRole><FormResponseDetailPage /></RequireInternalRole> },
      { path: '/search', element: <RequireInternalRole><SearchPage /></RequireInternalRole> },
      { path: '/search/chat', element: <RequireInternalRole><ChatPage /></RequireInternalRole> },
      { path: '/apps', element: <RequireInternalRole><AppsPage /></RequireInternalRole> },
      { path: '/connect', element: <SmiRingConnectPage /> },
      { path: '/connect/recordings', element: (
        <RequireInternalRole>
          <RequirePermission resource="connect_recording" action="read">
            <RecordingsListPage />
          </RequirePermission>
        </RequireInternalRole>
      ) },
      { path: '/connect/recordings/:id', element: (
        <RequireInternalRole>
          <RequirePermission resource="connect_recording" action="read">
            <RecordingPlayerPage />
          </RequirePermission>
        </RequireInternalRole>
      ) },
      { path: '/event-management', element: (
        <RequireInternalRole>
          <RequirePermission resource="event-management" action="read">
            <EventManagementPage />
          </RequirePermission>
        </RequireInternalRole>
      ) },
      { path: '/management', element: (
        <RequireInternalRole>
          <RequirePermission resource="management" action="read">
            <ManagementConsolePage />
          </RequirePermission>
        </RequireInternalRole>
      ) },
    ],
  },
]);

// アプリの起点
export default function App() {
  return (
    <AuthProvider>
      <FeedbackProvider>
        <FeedbackSystem />
        <RouterProvider router={router} />
      </FeedbackProvider>
    </AuthProvider>
  );
}