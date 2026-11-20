# Third-party software bundled with Roar: embedding model

Roar ships a small text-embedding model so that semantic codebase search runs
on the user's computer, without sending code anywhere. This directory holds the
assembled bundle; `npm run embeddings:prepare` downloads every file from a
pinned commit and verifies its size and SHA-256 (see
`scripts/prepare-embeddings.mjs`), and `manifest.json` records the result.

## granite-embedding-small-english-r2

- Model: IBM Granite Embedding Small English R2 (47M parameters, 384-dimensional
  embeddings, CLS pooling), <https://huggingface.co/ibm-granite/granite-embedding-small-english-r2>
- Files: the 8-bit quantized ONNX export from
  <https://huggingface.co/onnx-community/granite-embedding-small-english-r2-ONNX>
  at commit `1dc7835ba0cb9c76a3618d0bf0c427c97671b3c8` (`model_quantized.onnx`,
  `model_quantized.onnx_data`, `tokenizer.json`, `tokenizer_config.json`,
  `config.json`), unmodified.
- License: Apache License 2.0; the license text is shipped as
  `granite-embedding-small-english-r2/LICENSE`.

## Runtime

The model is executed by ONNX Runtime (`onnxruntime-node`, MIT License) and
tokenized by `@huggingface/tokenizers` (Apache License 2.0), both installed as
npm dependencies with their own license files.
