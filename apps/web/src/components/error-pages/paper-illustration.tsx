export function PaperIllustration({ status }: { status: "404" | "500" }) {
  return (
    <div className="error-paper-art" aria-hidden="true">
      <div className="error-paper-stack" />
      <div className="error-paper-sheet">
        <div className="error-paper-fold" />
        <span className="error-paper-status">{status}</span>
        <div className="error-paper-line" />
        <div className="error-paper-line error-paper-line-short" />
      </div>
      <div className="error-paper-tab" />
    </div>
  );
}
