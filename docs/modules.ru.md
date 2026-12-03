# Как добавить корпоративный модуль в toolring

Модуль — обычный ESM-пакет с именованными функциями. Разработчик реализует операции на TypeScript, оператор выбирает в YAML, какие из них увидит MCP-клиент. Собранный пакет можно установить рядом с уже работающей версией Toolring и подключить при следующем запуске сервера.

Ниже — рабочий пример `@company/catalog-tools`. Инструмент `service_owner` ищет команду, ответственную за сервис. Справочник для примера хранится в YAML, поэтому весь путь можно проверить локально.

## 1. Создайте пакет в workspace

Из корня репозитория создайте каталог `modules/catalog/src/`. Пакеты из `modules/*` уже входят в [pnpm workspace](../pnpm-workspace.yaml). Для команд ниже понадобится pnpm версии, указанной в поле `packageManager` корневого [package.json](../package.json).

**`modules/catalog/package.json`**

```json
{
  "name": "@company/catalog-tools",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    ".": "./dist/index.js",
    "./registry": "./registry.mjs"
  },
  "files": ["dist", "registry.mjs", "profile.yaml"],
  "scripts": {
    "build": "toolring-catalog-gen && tsc -p tsconfig.json",
    "prepack": "pnpm run build"
  },
  "dependencies": { "zod": "^3.25.0" },
  "devDependencies": {
    "@sudohackin/toolring-catalog-gen": "workspace:*",
    "@sudohackin/toolring-mcp": "workspace:*",
    "typescript": "^5.8.0"
  }
}
```

Драйверы и SDK, которые код импортирует при выполнении, добавляйте в `dependencies`. Для компилятора и контракта типов используйте `devDependencies`. Скопируйте настройки компилятора из рабочего модуля. Все команды сборки в этом разделе выполняются из корня репозитория.

```sh
cp modules/postgres/tsconfig.json modules/catalog/tsconfig.json
```

## 2. Опишите подключение и экспортируйте функцию

**`modules/catalog/src/index.ts`**

```ts
import { z } from "zod";
import type { ConnectionContext, ConnectionDefinition } from "@sudohackin/toolring-mcp/module";

const settings = z.object({
  owners: z.record(z.string().min(1)),
}).strict();

type Settings = z.infer<typeof settings>;
type Catalog = ReadonlyMap<string, string>;

export const connection = {
  schema: settings,
  connect({ owners }) {
    return new Map(Object.entries(owners));
  },
} satisfies ConnectionDefinition<Settings, Catalog>;

type OwnerParams = {
  /** Имя сервиса в справочнике. */
  service: string;
};

/** Найти команду по имени сервиса.
 * @example {"service":"billing"}
 */
export function findOwner(
  { service }: OwnerParams,
  { connection }: ConnectionContext<Catalog>,
) {
  const team = connection.get(service);
  if (team === undefined) throw new Error(`Сервис ${service} отсутствует в каталоге`);
  return { service, team };
}

export { operationMetadata } from "./operation-metadata.generated.js";
```

При `pnpm build` генератор читает точку входа `src/index.ts` и записывает `src/operation-metadata.generated.ts`. Следом `tsc` включает его в `dist`. Из описания функции и JSON-объекта в `@example` агент получает назначение и пример вызова. Имена и типы параметров берутся из полей первого аргумента, `?` означает необязательное поле. Комментарий к полю задаёт его описание. Для функции без аргументов список параметров пуст. Второй аргумент с подключением и прогрессом остаётся внутренним.

Уже при пустом `tools: []` запрос `toolring_catalog` с `{"module":"catalog"}` вернёт `catalog.findOwner` с описанием, обязательным строковым параметром `service` и примером. JavaScript-модули могут по-прежнему экспортировать `operationMetadata` вручную.

Для отдельного проекта после публикации генератора в доступном npm-реестре установите его как зависимость сборки: `pnpm add -D @sudohackin/toolring-catalog-gen typescript@~5.9`. В этом workspace используется зависимость `workspace:*`. Оператору достаточно скомпилированного модуля. [Параметры CLI, типы полей и теги](../packages/catalog-gen/README.md)

Для подключения к API или БД создавайте клиент в `connect(settings)`. В настройках можно принять имя переменной окружения и прочитать секрет при создании клиента. Передайте значение этой переменной процессу MCP-сервера через окружение. При `validate` сервер импортирует модуль и проверяет настройки. Первый вызов операции создаёт клиент, последующие вызовы с тем же именем подключения используют его повторно.

Операция получает параметры первым аргументом и может вернуть строку, JSON-сериализуемое значение или промис. Для операции без подключения достаточно обычной именованной функции и записи `call` в YAML. [Контракт типов](../src/module-contract.ts) · [Пример подключения к PostgreSQL](../modules/postgres/src/connection.ts)

## 3. Свяжите пакет с YAML

**`modules/catalog/registry.mjs`**

```js
export default {
  catalog: () => import("./dist/index.js"),
};
```

**`modules/catalog/profile.yaml`**

```yaml
connections:
  internal_catalog:
    module: catalog
    owners:
      billing: payments
      search: discovery

tools:
  - name: service_owner
    description: Найти команду, ответственную за сервис
    call: catalog.findOwner
    connection: internal_catalog
    params:
      - { name: service, type: string, required: true }
```

Здесь `catalog` — псевдоним из реестра, `findOwner` — точное имя экспорта, `internal_catalog` — набор настроек. Клиент видит имя `service_owner` и параметр `service`. Чтобы дать клиенту следующую операцию, экспортируйте функцию и добавьте запись в `tools`. YAML поддерживает параметры типов `string`, `number` и `boolean`. Для непустого массива строк укажите `type: "string[]"`.

Операция может использовать подключение другого модуля. При `call: reports.check_db` и `connection: pg_read` сервер загружает функцию из `reports`, а клиент для `ctx.connection` получает из подключения `pg_read`. Если у `connections.pg_read` стоит `module: postgresql`, настройки проверяет и клиент создаёт модуль `postgresql`. Пул общий для всех операций с тем же алиасом подключения. Функция должна принимать клиент этого типа.

### Прямой вызов функции через MCP

Начиная с toolring **0.2.0**, оператор может добавить в корень профиля
`allow-unpublished-tools: true`. После загрузки профиля в `tools/list` появится
`toolring_call`. Для вызова достаточно реестра и подключения из примера выше,
даже если список `tools` пуст. Параметры запроса MCP `tools/call` для этого примера:

```json
{
  "name": "toolring_call",
  "arguments": {
    "call": "catalog.findOwner",
    "connection": "internal_catalog",
    "args": { "service": "billing" }
  }
}
```

В `content[0].text` вернётся JSON с полями `service: "billing"` и
`team: "payments"`. Для асинхронной функции сервер дождётся результата.
Имя функции берите из `operations[].call` ответа `toolring_catalog`, имя
подключения — из `connections`. Для функций без подключения поле `connection`
можно опустить.

Без `call-policy` флаг открывает все именованные функции подключённых модулей.
В [примере политики для PostgreSQL](../modules/postgres/guarded.yaml) действует
`default: deny`. Поле `allowed-args` ограничивает имена аргументов, `when`
задаёт обязательные значения, а `action: confirm` запрашивает подтверждение
пользователя перед выполнением через клиент MCP. По умолчанию политика действует
только для `toolring_call`. Ту же функцию можно опубликовать с ограниченным
набором параметров. Чтобы применить политику также к опубликованным вызовам
и шагам последовательностей, укажите `scope: all` внутри `call-policy`. Ограничения
`params` из YAML действуют при вызове опубликованного инструмента. Чтобы
закрыть прямой вызов, удалите флаг или задайте `false` и примените профиль
через `toolring_reload`. Каталог и опубликованный `service_owner` останутся
доступны. [Пример с параметрами сборки Jenkins](../README.md#call-a-module-function-directly-with-toolring_call)

Чтобы разрешить все операции Jenkins и ограничить запуск сборки одной job, добавьте в профиль:

```yaml
call-policy:
  scope: all
  default: deny
  rules:
    - { call: "jenkins.*", action: allow }
    - call: jenkins.buildJob
      action: allow
      allowed-args: [job]
      when: { job: mobile/app }
```

Для `jenkins.buildJob` сервер проверяет только правила с этим точным именем, независимо от их порядка в YAML. Сборка с другой job, без `job` или с лишним аргументом получает `default: deny`. Тот же принцип действует для ограничения по `connection`. Остальные операции модуля, включая добавленные в будущем, попадают под `jenkins.*`.

## 4. Соберите и проверьте

```sh
pnpm install
pnpm build
node dist/index.js validate modules/catalog/profile.yaml --registry modules/catalog/registry.mjs
node dist/index.js inspect modules/catalog/profile.yaml --registry modules/catalog/registry.mjs
```

При добавлении зависимостей сохраните обновлённый `pnpm-lock.yaml` вместе с модулем. На CI используйте `pnpm install --frozen-lockfile`. Корневой `pnpm build` сначала собирает CLI и объявления типов, затем пакеты из `modules/*`. После первой сборки для правок в модуле достаточно `pnpm --filter @company/catalog-tools build`.

Для этого профиля `validate` подтвердит один инструмент, а `inspect` покажет связь `service_owner` с `catalog.findOwner`. Для операций без подключения наличие самого экспорта проверяется при первом вызове. Проверить выполнение можно через MCP-клиент по инструкции ниже.

## 5. Опубликуйте в npm-реестре и подключите модуль

**У автора или в CI.** Настройте корпоративный scope в `.npmrc` у издателя и у оператора. Например, для scope `@company` замените адрес ниже на URL вашего внутреннего npm-реестра.

```ini
@company:registry=https://npm.company.example/
```

После сборки и проверки из шага 4 авторизуйтесь в этом реестре принятым в компании способом. Из корня workspace опубликуйте нужный пакет:

```sh
pnpm --filter @company/catalog-tools publish
```

При публикации `prepack` запускает компиляцию TypeScript, а pnpm сам упаковывает файлы из `files` и отправляет их в реестр. Оператор получает готовый JavaScript в `dist/`.

**У оператора.** В проекте с установленным CLI Toolring установите опубликованную версию обычной командой `npm install @company/catalog-tools@0.1.0` или используйте pnpm, как в примере ниже. При первом подключении скопируйте пример профиля, выберите операции и передайте путь к реестру модулей при запуске. Файл `registry.mjs` связывает YAML с уже установленным кодом.

```sh
pnpm add @company/catalog-tools@0.1.0
pkg=./node_modules/@company/catalog-tools
cp "$pkg/profile.yaml" ./tools.yaml
pnpm exec toolring validate ./tools.yaml --registry "$pkg/registry.mjs"
pnpm exec toolring serve ./tools.yaml --registry "$pkg/registry.mjs"
```

`serve` работает по stdio. Чтобы клиент сам запускал сервер, укажите в его конфигурации команду и аргументы. Замените `/opt/company/mcp` на абсолютный путь к проекту оператора и убедитесь, что клиент может запустить `node`.

```json
{
  "mcpServers": {
    "company": {
      "command": "node",
      "args": [
        "/opt/company/mcp/node_modules/@sudohackin/toolring-mcp/dist/index.js",
        "serve",
        "/opt/company/mcp/tools.yaml",
        "--registry",
        "/opt/company/mcp/node_modules/@company/catalog-tools/registry.mjs"
      ]
    }
  }
}
```

После подключения вызовите `tools/list`. В списке появится `service_owner`. Вызов `tools/call` с именем `service_owner` и аргументами `{"service":"billing"}` вернёт текст с JSON `{"service":"billing","team":"payments"}`. При обновлении поднимите версию пакета, установите её в проект оператора и перезапустите MCP-сервер. Сборка CLI для этого не требуется.

Для локальной проверки до публикации можно передать пакет файлом. Например, из корня репозитория выполните `pnpm --filter @company/catalog-tools pack`, а в проекте оператора — `pnpm add /path/to/company-catalog-tools-0.1.0.tgz`. Команды подключения и проверки те же.

## Несколько модулей и отдельный репозиторий

Для нескольких модулей сделайте один `registry.mjs` в проекте оператора рядом с его `package.json`. Например, если там установлены каталог и PostgreSQL, реестр выглядит так:

```js
export default {
  catalog: () => import("@company/catalog-tools"),
  postgres: () => import("@sudohackin/toolring-postgres"),
};
```

Передайте `--registry /opt/company/mcp/registry.mjs` и объедините нужные подключения и записи `tools` в одном профиле. Псевдонимы задаются в `snake_case` и должны быть уникальны. Имена `text` и `json` заняты встроенными модулями. Относительный путь к `--registry` отсчитывается от рабочего каталога процесса, а импорты пакетов — от файла реестра.

Корпоративный модуль можно вести и в отдельном Git-репозитории. Скопируйте туда файлы пакета и `tsconfig.json`, а в `devDependencies` замените `workspace:*` на совместимую версию Toolring из внутреннего npm-реестра или на `file:./vendor/sudohackin-toolring-mcp-0.9.2.tgz` с собранным CLI. Запускайте `pnpm install` и `pnpm build` из корня этого пакета. Для выпуска новой версии выполните там же `pnpm publish` с настроенным корпоративным scope. Оператор устанавливает пакет по имени и версии, как в шаге 5.
