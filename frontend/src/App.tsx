import { useEffect } from 'react';
import { RouterProvider } from '@tanstack/react-router';
import { Toast } from './components/shared/Toast';
import { ThemeProvider } from './theme/ThemeContext';
import { useCirrusApp } from './state/useCirrusApp';
import { AppContext } from './state/AppContext';
import { router } from './router';

function App() {
  const app = useCirrusApp();

  useEffect(() => {
    document.documentElement.dataset.theme = app.theme;
  }, [app.theme]);

  // Route guards (`beforeLoad`) read `context.app`, which the router only
  // picks up when RouterProvider re-renders — so a navigate() fired in the
  // same tick as setCurrentUser(null) still saw the old user: the login
  // route bounced straight back to /inventory, leaving an empty protected
  // layout ("Unknown user") until a second sign-out click. Re-running the
  // guards once React has committed the new user lets the protected layout's
  // own guard redirect to the login screen (sign-out and session expiry).
  useEffect(() => {
    if (app.authChecked) void router.invalidate();
  }, [app.currentUser, app.authChecked]);

  return (
    <ThemeProvider theme={app.theme} setTheme={app.setTheme}>
      <AppContext.Provider value={app}>
        {app.authChecked && <RouterProvider router={router} context={{ app }} />}
      </AppContext.Provider>
      <Toast toast={app.toast} />
    </ThemeProvider>
  );
}

export default App;
