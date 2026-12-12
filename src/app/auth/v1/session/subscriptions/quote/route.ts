import { nativeQuote } from "../../quote/native-quote";

export function POST(request: Request) {
  return nativeQuote(request, "renewal");
}