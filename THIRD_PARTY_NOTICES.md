# Third-party notices

The shared tool codec's custom-tool wrapping, the Anthropic adapter's
reasoning/compaction replay design, and the Gemini adapter's wire-shape,
truncation, and thought-signature replay design are informed by
[opencodex](https://github.com/lidge-jun/opencodex), commit
4cb43cb0a8c6b60318cf0d63ffa8e57fd18407b2 (src/responses/parser-tools.ts,
src/responses/reasoning-envelope.ts, src/bridge/sse.ts,
src/adapters/anthropic.ts, src/adapters/google.ts,
src/adapters/google-truncation.ts, and src/adapters/google-tool-schema.ts).
The implementation here uses authenticated encryption and independent stream state.

MIT License

Copyright (c) 2026 opencodex contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
