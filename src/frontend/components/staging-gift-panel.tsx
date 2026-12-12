"use client";

import { useEffect, useRef, useState } from "react";
import { Button, InputText } from "@/frontend/components/sakai/form-foundation";
export type StagingGiftCheckout = { operationId: string; quoteHash: string };
type Action = "checkout" | "reveal" | "redeem";
export type StagingGiftSubmit = (action:Action,payload:object)=>Promise<{status:number;body:Record<string,unknown>|null}>;
const allowedCode = /^[\x21-\x7e]{1,128}$/u;

export function StagingGiftPanel({checkout,submit}: {checkout: StagingGiftCheckout | null; submit: StagingGiftSubmit}) {
  const [notice,setNotice] = useState("");
  const [issuedCode,setIssuedCode] = useState("");
  const [enteredCode,setEnteredCode] = useState("");
  const [busy,setBusy] = useState(false);
  const pending = useRef(false);
  const claimOperation = useRef<string | null>(null);
  useEffect(()=>{
    function clear(){setIssuedCode("");setEnteredCode("");claimOperation.current=null;}
    function restore(event: PageTransitionEvent){if(event.persisted)window.location.reload();}
    window.addEventListener("pagehide",clear);
    window.addEventListener("pageshow",restore);
    return ()=>{window.removeEventListener("pagehide",clear);window.removeEventListener("pageshow",restore);};
  },[]);
  async function act(action: Action) {
    if(pending.current || (action!=="redeem" && !checkout))return;
    if(action==="redeem" && !allowedCode.test(enteredCode)){setNotice("Введите тестовый код.");return;}
    pending.current=true;
    setBusy(true);setNotice("");setIssuedCode("");
    try {
      if(action==="redeem")claimOperation.current ??= crypto.randomUUID();
      const payload = action==="checkout" ? checkout! : action==="reveal" ? {operationId:checkout!.operationId}
        : {operationId:claimOperation.current,code:enteredCode};
      const response=await submit(action,payload);
      if(response.status===401){setEnteredCode("");setNotice("Сессия истекла. Войдите заново.");return;}
      if(response.status===404){setNotice(action==="reveal"?"Тестовый код пока недоступен.":"Тестовый код недоступен.");return;}
      if(response.status<200 || response.status>=300){setNotice("Нет подтверждения. Повторите эту же операцию.");return;}
      const body=response.body;
      if(body?.simulated!==true)throw new Error();
      if(action==="checkout" && response.status===202 && body.invoiceRef==="fixture-"+checkout!.operationId){
        setNotice("Тестовый счёт создан. Дождитесь подтверждения стендом.");return;
      }
      if(action==="checkout" && response.status===202 && body.verificationPending===true){
        setNotice("Стенд ещё не подтвердил счёт.");return;
      }
      if(action==="reveal" && response.status===200 && typeof body.code==="string" && allowedCode.test(body.code)){
        setIssuedCode(body.code);return;
      }
      if(action==="redeem" && response.status===200 && body.recorded===true){
        setNotice("Тестовый подарок погашен.");setEnteredCode("");claimOperation.current=null;return;
      }
      throw new Error();
    }catch{setNotice("Нет подтверждения. Повторите эту же операцию.");}
    finally{pending.current=false;setBusy(false);}
  }
  return <div className="flex flex-column gap-4">
    {checkout && <section aria-label="Покупатель">
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={busy} onClick={()=>void act("checkout")}>Создать тестовый счёт</Button>
        <Button type="button" disabled={busy} onClick={()=>void act("reveal")}>Показать тестовый код</Button>
      </div>
      {issuedCode && <p><code aria-label="Тестовый код покупателя">{issuedCode}</code>{" "}
        <Button type="button" onClick={()=>setIssuedCode("")}>Скрыть код</Button></p>}
    </section>}
    <form onSubmit={event=>{event.preventDefault();void act("redeem");}}>
      <label htmlFor="fixture-gift-code">Код тестового подарка</label>{" "}
      <InputText id="fixture-gift-code" type="password" maxLength={128} autoComplete="off" disabled={busy} value={enteredCode}
        onChange={event=>{setEnteredCode(event.currentTarget.value);claimOperation.current=null;}}/>
      <Button type="submit" disabled={busy}>Погасить тестовый подарок</Button>
    </form>
    <p role="status">{notice}</p>
  </div>;
}
