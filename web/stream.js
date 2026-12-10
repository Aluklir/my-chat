"use strict";

function textFromContent(content) {
  if (typeof content==="string") return content;
  if (Array.isArray(content)) {
    return content.filter(part=>part&&typeof part.text==="string")
      .map(part=>part.text).join("");
  }
  return "";
}

async function readStream(response, onEvent) {
  const contentType = response.headers.get("Content-Type") || "";
  if (!contentType.toLowerCase().includes("text/event-stream")) {
    const raw = await response.text();
    let data;
    try { data=JSON.parse(raw); }
    catch (_) { throw new Error("Вместо SSE получен неизвестный ответ: "+raw.slice(0,300)); }

    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    const choice = data.choices?.[0];
    if (!choice) throw new Error("В ответе нет choices");
    onEvent({
      choices:[{
        delta:{content:textFromContent(choice.message?.content) || choice.message?.refusal || ""},
        finish_reason:choice.finish_reason
      }],
      usage:data.usage
    });
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventLines = [];
  let finished = false;
  let finishReason = null;

  function dispatch() {
    if (!eventLines.length) return;
    const raw = eventLines.join("\n");
    eventLines = [];
    if (raw.trim()==="[DONE]") { finished=true; return; }

    let event;
    try { event=JSON.parse(raw); }
    catch (_) { throw new Error("Повреждён JSON в SSE"); }
    if (event.error) throw new Error(event.error.message || JSON.stringify(event.error));
    finishReason = event.choices?.[0]?.finish_reason || finishReason;
    onEvent(event);
  }

  function processLine(line) {
    line = line.replace(/\r$/,"");
    if (!line) return dispatch();
    if (line.startsWith("data:")) {
      eventLines.push(line.slice(5).replace(/^ /,""));
    }
  }

  try {
    while (!finished) {
      const {done,value} = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value,{stream:true});
      let end;
      while ((end=buffer.indexOf("\n"))>=0) {
        const line = buffer.slice(0,end);
        buffer = buffer.slice(end+1);
        processLine(line);
        if (finished) break;
      }
      if (done) {
        if (buffer) processLine(buffer);
        dispatch();
        if (!finished && !finishReason) {
          throw new Error("Поток ответа оборвался до подтверждения завершения.");
        }
        break;
      }
    }
  } finally {
    try { await reader.cancel(); } catch (_) {}
    reader.releaseLock();
  }
}

if (typeof module !== "undefined" && module.exports) module.exports = {readStream};
