import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import { ErrorBoundary } from "./components/ErrorBoundary";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary
      fallback={(error) => (
        <div className="app-crash" role="alert">
          <span>Cell Architecture Studio</span>
          <h1>The 3D stage stopped responding.</h1>
          <p>
            Reloading usually restores the viewer. Your saved progress and favorites are kept in
            local storage.
          </p>
          <pre>{error.message}</pre>
          <button type="button" onClick={() => window.location.reload()}>
            Reload the studio
          </button>
        </div>
      )}
    >
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
