"use strict";

function toAPI(message) {
  if (message.role === "assistant") {
    return {
      role:"assistant",
      content:message.content || ""
    };
  }

  // Отключение действует и на прежние форматы вложений.
  const attachments = message.attachmentsDisabled
    ? [] : (message.atts || []);

  let text = message.content || "";

  if (message.attachmentsDisabled && (message.atts || []).length) {
    text += (text ? "\n\n" : "") +
      "[Вложения этого сообщения исключены пользователем " +
      "и не переданы модели.]";
  }

  // Совместимость со старыми текстовыми вложениями.

  for (const attachment of attachments) {
    if (attachment.type === "text") {
      text += "\n\nФайл «" + attachment.name + "»:\n" +
        attachment.text;
    }
  }

  const parts = [];
  if (text) parts.push({type:"text", text});

  for (const attachment of attachments) {
    if (attachment.type === "upload") {
      parts.push({
        type:"local_file",
        id:attachment.id
      });

    } else if (attachment.type === "image") {
      parts.push({
        type:"image_url",
        image_url:{url:attachment.url}
      });

    } else if (attachment.type === "pdf") {
      parts.push({
        type:"file",
        file:{
          filename:attachment.name,
          file_data:attachment.url
        }
      });
    }
  }

  return {
    role:"user",
    content:parts.some(part => part.type !== "text")
      ? parts
      : text
  };
}

function successfulAssistant(message) {
  return message?.role==="assistant" &&
    !message.error &&
    !message.stopped &&
    (
      Boolean(String(message.content || "").trim()) ||
      Boolean(message.images?.length)
    );
}

function isImageAnswer(message, models) {
  return message.kind==="image" ||
    Boolean(message.images?.length) ||
    models.some(item=>
      item.img && (
        item.id===message.model ||
        item.id.split("/").pop()===message.model
      )
    );
}

function conversationTurns(messages) {
  const turns = [];

  for (const message of messages) {
    if (message.role==="user") {
      turns.push({user:message,answers:[]});
    } else if (message.role==="assistant" && turns.length) {
      turns[turns.length-1].answers.push(message);
    }
  }

  return turns;
}

function failedTurnAt(messages, index) {
  const user = messages[index];

  if (!user || user.role!=="user") return false;

  const answers = [];
  for (let next=index+1; next<messages.length; next++) {
    if (messages[next].role==="user") break;
    if (messages[next].role==="assistant") answers.push(messages[next]);
  }

  return answers.length>0 && !answers.some(successfulAssistant);
}

function buildHistory(messages, models, forImage=false, maxTurns=Infinity) {
  const output = [];
  const turns = conversationTurns(messages).filter((turn, index, all) =>
    index === all.length-1 || turn.user.contextIncluded || turn.answers.some(successfulAssistant)
  ).slice(-maxTurns);

  for (const [index, turn] of turns.entries()) {
    const isCurrent = index===turns.length-1;

    if (forImage && !isCurrent) {
      if (turn.user.content) output.push({role:"user", content:turn.user.content});
    } else if (turn.user.content || (turn.user.atts || []).length) {
      output.push(toAPI(turn.user));
    }

    // После нескольких повторов в сохранённой реплике могут быть разные ответы.
    const answer = turn.answers.reverse().find(successfulAssistant);
    if (!answer) continue;
    if (isImageAnswer(answer, models)) {
      const description = /^\s*I've generated the image for you\.?\s*$/i.test(answer.content)
        ? "" : answer.content;
      output.push({role:"assistant", content:description || "Изображение создано по запросу выше."});
    } else if (answer.content) {
      output.push(toAPI(answer));
    }
  }

  return output;
}


if (typeof module !== "undefined" && module.exports) {
  module.exports = {toAPI, buildHistory, failedTurnAt};
}
