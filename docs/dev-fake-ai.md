# Fake AI for testing (dev only)

This is a fake AI. It is not a real AI. It runs on your own computer, has no key, and does not use the internet.
Use it to try the chat and the import without paying for a real AI.

## Start it

```sh
node scripts/fake-llm-server.mjs 9911
```

It only listens on `127.0.0.1`, so no other computer can reach it.

## Use it in the app

1. Open **Settings > AI**.
2. Choose **OpenAI-compatible**.
3. Base URL: `http://127.0.0.1:9911/v1`
4. Model: any name, for example `fake`.
5. Key: any text of 8 characters or more, for example `fake-key-0000`.

## What it answers

- **Import:** it puts every row in the first category on your list.
- **Chat, with the word "spend":** it looks up your spending this month, then answers with the numbers.
- **Chat, with the word "afford" and an amount:** it checks that amount and answers with the numbers.
- **Any other chat question:** it says `I am a fake AI for tests.`

## Run the tests

```sh
npm test
```

The tests start the fake AI on a random port by themselves. You do not need to start it for the tests.
