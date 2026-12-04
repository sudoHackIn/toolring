# Работа с toolring

## Найди нужную операцию

Если в `tools/list` есть `run_bash`, передай пайп в поле `script`. Например,
`jenkins_info --job mobile/app | jq -r '.fullName' | jenkins_build --job @stdin --branch main`.
Отдельное слово `@stdin` передаёт одну непустую строку из предыдущей стадии
одним аргументом. Для предпросмотра передай `dryRun: true` рядом с `script`. [Формат вызова и параметры](RUN-BASH.ru.md)

При `allow-unpublished-tools: true` можно использовать имя `module.function` из каталога как стадию пайпа. Например, `jenkins.getJobInfo --job mobile/app --field fullName | jenkins.buildJob --job @stdin`. Для такой стадии действуют `bash-policy` и `call-policy`. Флаги передают строки, для остальных типов используй один JSON-объект. Подключение передавай через `--connection ИМЯ`.

**Что можно вызвать сейчас?** Запроси `tools/list`. Сервер перечислит инструменты, опубликованные активным YAML, и служебные инструменты, включая `toolring_reload`. Для вызова возьми из ответа точное имя с учётом `prefix` и входную схему.

**Что ещё можно опубликовать?** Вызови MCP-инструмент `toolring_catalog` с `{}`. Поле `modules` содержит псевдонимы из активного реестра, разделов `modules` и `mcp-servers` и встроенных модулей. Выбери псевдоним из ответа и передай его вторым вызовом, например `{"module":"postgres"}`.

Для подключённого MCP-сервера ответ содержит имя в `operations[].call` и JSON-схему аргументов в `inputSchema`. При включённом `allow-unpublished-tools` это имя можно передать в `toolring_call` или использовать как стадию `run_bash`. Алиас уже выбирает сервер.

В `operations[].call` найдёшь готовые ссылки для YAML, например `postgres.execute_select`. Поле `publishedAs` содержит MCP-имена прямых вызовов операции, а `usedInSteps` — имена инструментов, использующих её внутри последовательности. Если оба списка пусты, операцию можно выбрать для новой записи `tools`. Поле `connections` перечисляет имена подключений модуля из активного профиля.

**Как вызвать функцию до публикации?** Начиная с версии 0.2.0, при верхнеуровневом `allow-unpublished-tools: true` сервер показывает `toolring_call` в `tools/list`. При отсутствии флага или при `false` используй опубликованные инструменты. Каталог доступен в обоих режимах.

Возьми `call` из каталога и передай параметры функции в объекте `args` (по умолчанию `{}`). Если нужно подключение, укажи его имя в поле `connection` рядом с `call`. Например, аргументы `toolring_call` для локальной фикстуры Jenkins выглядят так:

```json
{"call":"jenkins.getJobInfo","args":{"job":"mobile/app"}}
```

Если в профиле задана `call-policy`, сервер проверяет функцию, подключение и аргументы при вызове через `toolring_call`. Опубликованные инструменты принимают параметры по своей схеме. При явном `scope: all` политика распространяется и на их вызовы функций модулей. При `confirm` клиент MCP запросит разрешение пользователя на этот вызов. При отказе остановись. Менять правила доступа может оператор.

Сервер дождётся результата, в том числе у асинхронной функции. Проверь `isError` и прочитай `content[0].text`. В ответе фикстуры `property[0].parameterDefinitions` содержит типы, варианты выбора и значения по умолчанию для YAML инструмента сборки.

Для уже опубликованного инструмента получи схему через `tools/list`. Для новой операции прочитай её `description`, `params` и пример аргументов `example` в каталоге. Используй их при составлении YAML и проверь профиль через `validate` с тем же реестром. Если автор модуля опустил метаданные, сверь параметры по документации, типам или примерам профиля установленной версии пакета. Если сервер старой версии и каталог отсутствует, посмотри файл `--registry`, локальные `modules` и встроенные модули `text` и `json`.

Например, вызови `toolring_catalog` с `{"module":"json"}`. У операции `json.format` ты увидишь параметр `text` типа `string`, пометку `required: true` и пример `{"text":"{\"id\":1}"}`. Этого достаточно, чтобы составить запись `format_json` из примера ниже. Каталог доступен даже при `tools: []`.

Если разрабатываешь свой TypeScript-модуль, добавь `@sudohackin/toolring-catalog-gen` в его `devDependencies`. Опиши назначение функции и JSON-пример в `@example`, типизируй поля первого аргумента и экспортируй `operationMetadata` из `./operation-metadata.generated.js`. Сборка модуля (`toolring-catalog-gen && tsc -p tsconfig.json`) подготовит этот экспорт для каталога.

## Опубликуй инструмент в YAML

Этот пример состоит из двух файлов. Сохрани профиль как `tools.yaml`, а JavaScript рядом с ним в `tools/text.mjs`. Для примера достаточно Node.js и Git. Внешний реестр и подключение к БД не требуются.

**`tools.yaml`**

```yaml
modules:
  checks: ./tools/text.mjs

tools:
  - name: check_branch_name
    description: Проверить, допустимо ли имя ветки Git
    command: git
    args: [check-ref-format, --branch]
    params:
      - { name: branch, positional: true, required: true }

  - name: format_json
    description: Отформатировать JSON с отступами
    call: json.format
    params:
      - { name: text, type: string, required: true }

  - name: format_json_object
    description: Проверить, что входной JSON содержит объект, и отформатировать его
    params:
      - { name: text, type: string, required: true }
    steps:
      - call: checks.requireObject
      - call: json.format

  - name: hash_texts
    description: Вычислить SHA-256 каждой строки в порядке ввода
    handler: ./tools/text.mjs
    params:
      - { name: texts, type: "string[]", required: true }
```

**`tools/text.mjs`**

```js
import { createHash } from "node:crypto";

export function requireObject({ text }) {
  const value = JSON.parse(text);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Ожидается JSON-объект.");
  }
}

export default async function hashTexts({ texts }, { reportProgress }) {
  const hashes = [];
  for (const text of texts) {
    hashes.push(createHash("sha256").update(text, "utf8").digest("hex"));
    await reportProgress({
      progress: hashes.length,
      total: texts.length,
      message: `Обработано строк: ${hashes.length} из ${texts.length}`,
    });
  }
  return { hashes };
}
```

| Механизм | Пример вызова | Что произойдёт |
|---|---|---|
| `command` | `check_branch_name({"branch":"feature/search"})` | Сервер запустит `git check-ref-format --branch feature/search`. Каждый элемент `args` и значение позиционного параметра передаются отдельными аргументами процесса. |
| `call` | `format_json({"text":"{\"id\":1}"})` | Сервер вызовет именованную функцию `format` встроенного модуля `json`. Для операции с подключением укажи в YAML также `connection` с именем из активного профиля. |
| `steps` | `format_json_object({"text":"{\"id\":1}"})` | Шаги по очереди получат исходный `{ text }`. После успешной проверки клиент получит результат `json.format`. При ошибке первого шага второй не запустится. |
| `handler` | `hash_texts({"texts":["alpha","beta"]})` | Сервер вызовет экспорт по умолчанию из `.mjs` и вернёт два хеша. Обработчик может импортировать локальные модули и установленные npm-пакеты, вызывать их функции и передавать результаты между вызовами. |

### Как клиент получает прогресс

Обработчик и именованные функции модуля получают `reportProgress` во втором аргументе. Дожидайся каждого уведомления через `await` и увеличивай `progress` в пределах всего вызова, включая все его шаги. Поля `total` и `message` необязательны. Итоговый результат передай через `return`.

Клиент запрашивает уведомления `notifications/progress` через `_meta.progressToken` в `tools/call`. В TypeScript SDK для этого достаточно передать `onprogress` подключённому клиенту:

```ts
const result = await client.callTool(
  { name: "hash_texts", arguments: { texts: ["alpha", "beta"] } },
  undefined,
  { onprogress: ({ progress, total, message }) => console.error(progress, total, message) },
);
```

При запрошенном прогрессе сервер отправит два уведомления (1 из 2 и 2 из 2), затем результат с массивом `hashes`. Обработку и отображение уведомлений определяет клиент. Без подписки сервер вернёт только итог вызова.

## Проверь и примени изменение

1. **После каждой правки профиля запусти `validate` до перезагрузки сервера.** Используй ту же версию CLI, тот же YAML и тот же реестр, что у работающего сервера. Если команда завершилась с ошибкой, исправь её и повтори проверку. При `unknown module alias` сверь псевдоним и путь к реестру.
2. Запусти `inspect` с теми же путями. Сверь имя, целевую функцию и параметры. Для обработчика или операции без подключения загрузку экспорта и его поведение проверь отдельным вызовом на фикстуре.
3. После успешной проверки вызови MCP-инструмент `toolring_reload` с аргументами `{}`, если он есть в `tools/list`. Он перечитывает уже сохранённый YAML текущего сервера. При ошибке остаётся активен предыдущий набор инструментов. Изменения реестра, настроек подключений и уже загруженного JavaScript требуют перезапуска сервера.
4. Снова запроси `tools/list` и сверь опубликованную схему. Для проверки нового инструмента выполни безопасный вызов на тестовых данных. Если клиент даёт только MCP-доступ, для редактирования файла и запуска CLI понадобится доступ к рабочей копии со стороны оператора.

Пример команд для профиля с внешним реестром. Подставь пути активного сервера. Если внешний реестр не используется, опусти `--registry` в обеих командах.

```sh
toolring validate ./tools.yaml --registry ./registry.mjs
toolring inspect ./tools.yaml --registry ./registry.mjs
```
