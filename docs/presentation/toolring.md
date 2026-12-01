---
marp: true
lang: ru
title: toolring · Инструменты под задачу агента
description: Переиспользуемые инструменты, профили сценариев и Bash-пайпы с MCP
theme: default
size: 16:9
paginate: true
style: |
  section { background: #f8f6ed; color: #152f29; font-family: Arial, sans-serif; font-size: 32px; padding: 54px 74px; }
  h1, h2, h3 { color: #152f29; letter-spacing: -0.035em; line-height: 1.12; }
  h1 { font-size: 76px; }
  h2 { font-size: 53px; margin-bottom: .48em; }
  h3 { font-size: 33px; margin: .6em 0 .1em; }
  p { margin: .35em 0; }
  code { color: #006451; background: transparent; font-family: Menlo, Consolas, monospace; }
  pre { background: #e7eee6; border: 0; border-left: 5px solid #006451; padding: 16px 21px; font-size: 26px; }
  section.dark { background: #142f29; color: #faf8ef; }
  section.dark h1, section.dark h2 { color: #b6f3ce; }
  section.dark code { color: #b6f3ce; }
  section.dark pre { background: transparent; border: 0; padding: 18px 0; font-size: 20px; }
  section.dark pre code { color: #b6f3ce; }
  section.title h1 { font-size: 110px; margin: 0; }
  section.title h2 { font-size: 48px; color: #faf8ef; max-width: 950px; }
  section.title p { max-width: 920px; font-size: 32px; }
  section.sources { font-size: 28px; }
  section.profile pre { font-size: 24px; }
  section::after { color: #567166; font-size: 17px; }
  section.dark::after { color: #c1d9cb; }
---

<!-- _class: dark title -->
<!-- _paginate: false -->

# toolring

## MCP-сервер для сборки инструментов под задачу агента

Команда подключает готовые операции и описывает в YAML, какие инструменты увидит агент в каждом сценарии.

---

<!-- _class: profile -->

## Собери мобильное приложение из main

```yaml
modules:
  jenkins: ./jenkins.mjs
tools:
  - name: build_app
    description: Собрать мобильное приложение из выбранной ветки
    call: jenkins.buildJob
    params:
      - { name: job, default: mobile/app, enum: [mobile/app] }
      - { name: branch, default: main }
```

Агент вызывает **build_app** с `{}`. Сервер подставляет имя задания и ветку, затем вызывает `jenkins.buildJob` с этими параметрами:

```json
{"job": "mobile/app", "branch": "main"}
```

---

## Готовые инструменты для команды проекта

**Команда один раз описывает задачу в YAML.** Для сборки приложения нужен инструмент `build_app`: он запускает задание `mobile/app`, а при вызове можно выбрать ветку. Как обратиться к Jenkins, уже знает модуль.

**Профиль хранится в репозитории вместе с кодом.** Каждый, кто подключил этот профиль к своему агенту, получает тот же инструмент с теми же параметрами.

Например, тестировщик просит: «Собери приложение из ветки `release/2.1`». Агенту достаточно передать в `build_app` только имя ветки.

---

<!-- _class: profile -->

## Одна сборка, два способа вызова

**Для разработчика:** `build_app` принимает `{"branch":"feature/login"}`. Имя задания уже задано в профиле.

**Для пайпа:** публикуем ту же функцию под именем `jenkins_build`. Теперь имя задания можно передать из предыдущего шага.

```yaml
name: jenkins_build
description: Собрать задание, выбранное на предыдущем шаге
call: jenkins.buildJob
params:
  - { name: job, required: true, enum: [mobile/app] }
  - { name: branch }
```

---

<!-- _class: profile sources -->

## Что может вызвать агент

1. **Node.js API.** `handler` указывает файл, в котором обработчик вызывает SDK сервиса.
2. **Функция модуля.** `call: jenkins.buildJob` привязывает инструмент к готовой функции.
3. **Внешняя команда.** `command` публикует CLI. В пайпе доступны команды Bash, например `jq`.
4. **Вызов без публикации.** При `allow-unpublished-tools: true` агент передаёт в `toolring_call` имя операции и её аргументы:

```json
{"call": "jenkins.getJobInfo",
 "args": {"job": "mobile/app"}}
```

---

<!-- _class: dark -->

## Bash и MCP в одном пайпе

Агент передаёт одну строку в `run_bash`.

```text
jenkins_info --job mobile/app | jq -r '.fullName' | jenkins_build --job @stdin --branch main
```

1. **jenkins_info** возвращает описание задания в JSON.
2. **jq** извлекает из поля `fullName` строку `mobile/app`.
3. **jenkins_build** получает эту строку через `--job @stdin` и ветку через `--branch main`.

В контекст агента попадает результат последнего шага.

---

<!-- _class: profile -->

## Список подов только в namespace mobile

В этом профиле `run_bash` разрешает читать список подов своего проекта. Правило проверяет аргументы `kubectl` на любом шаге пайпа.

```yaml
bash-policy:
  default: deny
  rules:
    - command: kubectl
      action: allow
      match:
        positionals: [get, pods]
        flags:
          - { names: [-n, --namespace], required: true, value: mobile }
```

**Разрешено**　`kubectl get pods -n mobile`  
**Запрещено**　`kubectl get pods -n prod`
