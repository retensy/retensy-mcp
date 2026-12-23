/**
 * Ожидание ответа MCP-процесса в тестах. Скорость раннера не важна: ждём сам ответ, а null (провал проверки) отдаём,
 * если процесс завершился или ответа нет две минуты - это уже зависание, а не медленный старт.
 */
export function waitReply(child, reply, ms = 120_000) {
  return new Promise((resolve) => {
    const done = (v) => { clearTimeout(timer); child.off("exit", gone); resolve(v); };
    const gone = () => done(null);
    const timer = setTimeout(gone, ms);
    if (child.exitCode !== null || child.signalCode !== null) return gone();
    child.once("exit", gone);
    reply.then(done);
  });
}
