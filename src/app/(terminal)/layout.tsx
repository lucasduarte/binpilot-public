import Terminal from "@/components/terminal";

export default function TerminalLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      <Terminal />
      {children}
    </>
  );
}
