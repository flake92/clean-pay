export function FormMessage({ text, tone = "error" }: { text: string; tone?: "error" | "success" }) {
  if (!text) return null;
  return <p className={`p-message p-message-${tone} m-0 p-3`} role={tone === "error" ? "alert" : "status"}>{text}</p>;
}
