import { makeNativeOrderRehearsalJournal } from "../../src/backend/integrations/remnashop/native-order-rehearsal-journal";

export function makeNativeOrderPostgresRehearsal(...args: Parameters<typeof makeNativeOrderRehearsalJournal>) {
  if (process.env.NODE_ENV !== "test") throw new Error("Native order journal is an isolated test adapter");
  return makeNativeOrderRehearsalJournal(...args);
}
