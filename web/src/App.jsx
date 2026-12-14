// 入口路由（B0）：新外壳 + 流程图里的新地址；旧地址暂留（B7 收尾时全部改成重定向）。
import { BrowserRouter, Routes, Route, Navigate, useNavigate } from 'react-router-dom';
import { lazy, Suspense, useEffect } from 'react';
import { AppProvider, useApp } from './lib/store.jsx';
import { Toasts } from './components/ui.jsx';
import VerifyModals from './components/VerifyModal.jsx';
import Shell from './components/Shell.jsx';
import Auth from './pages/Auth.jsx';
import Home from './pages/Home.jsx';
import Welcome from './pages/Welcome.jsx';
import { get, post } from './lib/api.js';

const Work = lazy(() => import('./pages/Work.jsx'));
const Works = lazy(() => import('./pages/Works.jsx'));
const Industry = lazy(() => import('./pages/Industry.jsx'));
const Devices = lazy(() => import('./pages/Devices.jsx'));
const Credits = lazy(() => import('./pages/Credits.jsx'));
const Admin = lazy(() => import('./pages/Admin.jsx'));
const Holding = lazy(() => import('./pages/Holding.jsx'));
const Pick = lazy(() => import('./pages/work/Pick.jsx'));
const Library = lazy(() => import('./pages/Library.jsx'));
const Settings = lazy(() => import('./pages/Settings.jsx'));
const ProductGuide = lazy(() => import('./pages/ProductGuide.jsx'));
const People2 = lazy(() => import('./pages/People2.jsx'));

function Splash() { return <div style={{ height: '100vh', display: 'grid', placeItems: 'center' }}><img src="/logo.svg" width="44" style={{ animation: 'breathe 1.4s infinite' }} alt="" /></div>; }

/** 在电脑客户端里打开时：登录后自动把本机客户端和账号配对 */
function AutoPair() {
  const { account, client } = useApp();
  useEffect(() => {
    if (!account || !window.ljClient) return;
    window.ljClient.state().then(async (s) => { if (!s.paired || (!client.online && !s.connected)) { const r = await post('/api/client/pair-token'); await window.ljClient.pair(r.token); } }).catch(() => {});
  }, [account?.id]);
  return null;
}

/** 侧栏「找爆款」：去最近一条还在找 / 等你挑的作品，没有就回首页。 */
function Find() {
  const nav = useNavigate();
  const { toast } = useApp();
  useEffect(() => {
    get('/api/works').then((r) => {
      const w = (r.works || []).find((x) => ['finding', 'choosing'].includes(x.state));
      if (w) return nav(`/works/${w.id}`, { replace: true });
      toast('先去首页说说想做什么');
      nav('/', { replace: true });
    }).catch(() => nav('/', { replace: true }));
  }, []);
  return <div className="card"><div className="skeleton" style={{ height: 40, width: 260 }} /></div>;
}

function Gate() {
  const { account } = useApp();
  if (account === undefined) return <Splash />;
  if (!account) return <Auth />;
  if (!account.onboarded) return <Welcome />; // 首次登录：选行业（只出现一次）
  const S = (el) => <Shell>{el}</Shell>;
  return (
    <>
      <AutoPair />
      <Suspense fallback={<Shell><div className="skeleton" style={{ height: 40, width: 280 }} /></Shell>}>
        <Routes>
          <Route path="/" element={S(<Home />)} />
          <Route path="/find" element={S(<Find />)} />
          <Route path="/works" element={S(<Works />)} />
          <Route path="/works/:id" element={S(<Work />)} />
          <Route path="/works/:id/pick/:bid" element={S(<Pick />)} />
          <Route path="/library" element={S(<Library />)} />
          <Route path="/library/products/:id" element={S(<ProductGuide />)} />
          <Route path="/settings" element={S(<Settings />)} />
          <Route path="/settings/people" element={S(<People2 />)} />
          <Route path="/credits" element={S(<Credits />)} />
          <Route path="/admin/*" element={S(<Admin />)} />
          {/* 旧地址暂留 */}
          <Route path="/people" element={<Navigate to="/library?tab=person" replace />} />
          <Route path="/products" element={<Navigate to="/library?tab=product" replace />} />
          <Route path="/materials" element={<Navigate to="/library" replace />} />
          <Route path="/industry" element={S(<Industry />)} />
          <Route path="/devices" element={S(<Devices />)} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </Suspense>
      <VerifyModals />
    </>
  );
}

export default function App() { return <AppProvider><BrowserRouter><Gate /><Toasts /></BrowserRouter></AppProvider>; }
