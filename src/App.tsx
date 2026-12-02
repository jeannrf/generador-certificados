import React, { useState, useEffect } from 'react';
import { Award, Mail } from 'lucide-react';
import { Wizard } from './features/wizard/Wizard';
import { MailerWizard } from './features/mailer/MailerWizard';
import { LandingPage } from './features/landing/LandingPage';
import { HistoryPage } from './features/history/HistoryPage';
import { AccountMenu } from './features/auth/AccountMenu';
import { BrandLogo } from './ui/BrandLogo';

export type Service = 'certificates' | 'mailer';
type View = 'home' | 'history' | Service;

const VIEW_HASH: Record<Exclude<View, 'home'>, string> = {
  certificates: '#certificados',
  mailer: '#correos',
  history: '#historial',
};

const SERVICE_TABS: { service: Service; label: string; icon: React.ElementType }[] = [
  { service: 'certificates', label: 'Certificados', icon: Award },
  { service: 'mailer', label: 'Correos', icon: Mail },
];

function viewFromHash(hash: string): View {
  // '#generator' se mantiene por compatibilidad con enlaces antiguos
  if (hash === VIEW_HASH.certificates || hash === '#generator') return 'certificates';
  if (hash === VIEW_HASH.mailer) return 'mailer';
  if (hash === VIEW_HASH.history) return 'history';
  return 'home';
}

export const App: React.FC = () => {
  const [view, setView] = useState<View>(() =>
    typeof window !== 'undefined' ? viewFromHash(window.location.hash) : 'home'
  );

  useEffect(() => {
    const handleHashChange = () => setView(viewFromHash(window.location.hash));
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  const navigateTo = (target: Exclude<View, 'home'>) => {
    window.location.hash = VIEW_HASH[target];
    setView(target);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const navigateToHome = () => {
    window.location.hash = '';
    setView('home');
    window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
    document.documentElement.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
    document.body.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
    requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
      document.documentElement.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
    });
  };

  const accountMenu = <AccountMenu onOpenHistory={() => navigateTo('history')} />;

  if (view === 'home') {
    return <LandingPage onSelectService={navigateTo} accountMenu={accountMenu} />;
  }

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 font-sans text-slate-800">
      {/* Header en vista de los servicios */}
      <header className="bg-white/90 backdrop-blur-md border-b border-slate-200 sticky top-0 z-40">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center shrink-0">
            <BrandLogo
              size="compact"
              onClick={navigateToHome}
            />
          </div>

          <div className="flex min-w-0 items-center gap-2">
            {/* Cambio rápido entre servicios */}
            <nav
              aria-label="Servicios"
              className="inline-flex shrink-0 rounded-xl border border-slate-200 bg-slate-50 p-1 text-xs font-semibold"
            >
              {SERVICE_TABS.map(({ service, label, icon: Icon }) => (
                <button
                  key={service}
                  type="button"
                  onClick={() => navigateTo(service)}
                  aria-current={view === service ? 'page' : undefined}
                  className={`inline-flex items-center gap-1 sm:gap-1.5 px-2 sm:px-3 py-1.5 rounded-lg transition-colors cursor-pointer ${
                    view === service
                      ? 'bg-[#208077] text-white shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {/* En móvil sin icono: así caben el logo y el botón de cuenta */}
                  <Icon className="hidden sm:block w-3.5 h-3.5" aria-hidden="true" />
                  {label}
                </button>
              ))}
            </nav>
            {accountMenu}
          </div>
        </div>
      </header>

      {/* Main Content Area */}
      <main className="flex-1 flex flex-col">
        {view === 'certificates' && <Wizard />}
        {view === 'mailer' && <MailerWizard />}
        {view === 'history' && <HistoryPage onStart={navigateTo} />}
      </main>
    </div>
  );
};

export default App;
