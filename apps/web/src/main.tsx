import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Link, Route, Routes } from "react-router-dom";
import { DocumentList } from "./DocumentList";
import { DocumentDetailPage } from "./DocumentDetail";
import "./styles.css";

function NotFound() {
  return (
    <div className="page">
      <h1>Page not found</h1>
      <p className="muted">There's nothing at this address.</p>
      <Link to="/">← Back to documents</Link>
    </div>
  );
}

const queryClient =new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } } });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <header className="topbar">
          <Link to="/">Document Review</Link>
        </header>
        <main>
          <Routes>
            <Route path="/" element={<DocumentList />} />
            <Route path="/documents/:id" element={<DocumentDetailPage />} />
            {/* Client-side 404: the app loaded (nginx served index.html) but no route matched. */}
            <Route path="*" element={<NotFound />} />
          </Routes>
        </main>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
