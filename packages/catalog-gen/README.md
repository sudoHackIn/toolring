# @sudohackin/toolring-catalog-gen

Генерирует экспорт `operationMetadata` для каталога toolring из TypeScript и комментариев TSDoc. Запускается в проекте автора модуля во время сборки.

## Подключение

В workspace Toolring добавьте `"@sudohackin/toolring-catalog-gen": "workspace:*"` в `devDependencies`. Для отдельного проекта после публикации пакета в вашем реестре выполните:

```sh
pnpm add -D @sudohackin/toolring-catalog-gen typescript@~5.9
```

Добавьте в `package.json` вашего TypeScript-модуля:

```json
{
  "scripts": {
    "build": "toolring-catalog-gen && tsc -p tsconfig.json",
    "prepack": "pnpm run build"
  }
}
```

В `src/index.ts` экспортируйте функции и сгенерированные метаданные. Пример целиком:

```ts
type LookupParams = {
  /** Имя сервиса. */
  service: string;
  /** Состав результата.
   * @defaultValue "short"
   */
  format?: "short" | "full";
};

/** Получить описание сервиса.
 * @example {"service":"billing","format":"full"}
 */
export function describe({ service, format = "short" }: LookupParams) {
  return format === "short" ? service : { service, format };
}

export { operationMetadata } from "./operation-metadata.generated.js";
```

Запустите `pnpm build` и включите `dist` в публикуемый пакет. Если модуль зарегистрирован под именем `services`, вызов `toolring_catalog({"module":"services"})` покажет `services.describe` до публикации в YAML. Сгенерированный исходник можно добавить в `.gitignore`.

## Что читает генератор

- Именованные экспортированные функции с описанием, включая реэкспорты и функции в `const`. Для псевдонима используется экспортируемое имя. Функция без описания остаётся доступной в каталоге по имени.
- Поля первого аргумента, включая унаследованные поля и пересечения типов. Для параметра поддерживаются `string`, `number`, `boolean`, массив строк и перечисление строковых литералов. Для точного различения типов используйте `strict: true`. Второй аргумент функции — контекст выполнения.
- `@example` на функции содержит один JSON-объект с аргументами. Можно использовать блок Markdown с языком `json`. Генератор проверяет имена, типы и обязательные поля примера.
- `@defaultValue` на поле содержит JSON-значение. Укажите тот же default, что применяется кодом функции. Если JS-функция принимает несколько представлений одного поля, тег `@catalogType string` (также `number`, `boolean`, `string[]`) позволяет явно указать представление для YAML. Автор отвечает за его поддержку в функции.

По умолчанию команда читает `tsconfig.json` и `src/index.ts` из текущей директории и создаёт `src/operation-metadata.generated.ts`. Для другой структуры укажите пути и обновите реэкспорт:

```sh
toolring-catalog-gen --project tsconfig.module.json --entry lib/module.ts --out lib/catalog.generated.ts
```

Код операций при генерации не исполняется. Ошибка компиляции, неподдерживаемый тип или неверный пример останавливают сборку до замены файла. Сборка готового npm-пакета генератора в этом репозитории запускается командой `pnpm --filter @sudohackin/toolring-catalog-gen build`.
