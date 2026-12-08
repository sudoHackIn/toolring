# Один вызов `run_bash`

По умолчанию сервер ищет `bash` в `PATH`. Если на сервере есть `/bin/sh`, путь к нему можно указать в YAML-профиле. Поле `shell` принимает имя или путь к POSIX-совместимой оболочке.

```yaml
bash-policy:
  shell: /bin/sh
  external-commands: [jq, grep]
```

Если в `tools/list` есть `run_bash`, передай пайп строкой в `arguments.script` вызова MCP `tools/call`. Пример ниже содержит параметры `tools/call` для профиля `examples/pipeline.yaml`.

```json
{
  "name": "run_bash",
  "arguments": {
    "script": "jenkins_info --job mobile/app | jq -r '.fullName' | jenkins_build --job @stdin --branch main"
  }
}
```

`jenkins_info` возвращает JSON. Команда `jq -r` извлекает строку `mobile/app`. Тул `jenkins_build` получает параметры `{"job":"mobile/app","branch":"main"}`. Агенту возвращается результат последней стадии.

- Соединяй опубликованные MCP-тулы и разрешённые внешние команды через `|`. Для одного поля можно сократить первые две стадии до `jenkins_info --job mobile/app --field fullName`.
- Пиши `@stdin` отдельным словом без кавычек. Вывод предыдущей стадии должен содержать одну непустую строку. Пробелы внутри неё сохраняются в одном аргументе.
- Известные значения передавай флагами, например `--branch main`. Для переменной укажи `"vars": {"BRANCH": "main"}` рядом с `script` и используй `--branch "$BRANCH"` внутри пайпа.

Если профиль включает `allow-unpublished-tools: true`, бери имя стадии из `operations[].call` в `toolring_catalog`. Например, `jenkins.getJobInfo --job mobile/app --field fullName | jenkins.buildJob --job @stdin`. Обе стадии должны быть разрешены `bash-policy` и `call-policy`. Флаги передают строки, включая значения из `@stdin`. Для чисел, булевых значений и вложенных объектов передай один JSON-объект в кавычках или по stdin. Для операции с подключением укажи `--connection ИМЯ` из каталога.

Чтобы проверить пайп перед запуском, добавь `dryRun: true` в аргументы этого же MCP-тула:

```json
{"name":"run_bash","arguments":{"dryRun":true,"script":"jenkins_info --job mobile/app --field fullName | jenkins_build --job @stdin"}}
```

Ответ перечислит решение и причину для каждой стадии. `confirm` означает, что при запуске понадобится подтверждение. `pending` означает, что окончательная проверка ждёт stdout предыдущей стадии. При `deny` смотри `reason` в `structuredContent.stages`. Предпросмотр не запускает процессы и обработчики, поэтому ошибки внутри самих инструментов могут обнаружиться только при исполнении. Для исполнения повтори вызов без `dryRun`. Серверный флаг `serve --dry-run` включает предпросмотр для всех вызовов.

Сервер проверяет команды до старта, а значение `@stdin` — перед запуском получателя. При `confirm` клиент запрашивает разрешение на вычисленный вызов.

В пайпе `jenkins_logs_tail | grep ERROR` команда читает потоковый вывод тула по мере поступления. Агент получает итог после завершения пайпа. [API потоковых тулов](TOOL-STDOUT.md)

Если `grep` завершился с кодом 1, пайп продолжится с его stdout, обычно пустым. Например, `jenkins_logs_tail | grep ERROR` без совпадений вернёт пустой текст. Ошибки команд по-прежнему прерывают пайп.
