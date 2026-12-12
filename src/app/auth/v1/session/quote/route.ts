import { nativeQuote } from "./native-quote";

export function POST(request: Request) {
  return nativeQuote(request, "base");
}