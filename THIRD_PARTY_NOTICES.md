# 第三方组件与许可声明

本扩展内置了以下第三方组件。按 MIT 许可要求，在此保留其版权与许可声明。

## framegen — RIFE v7-small 推理运行时

- 内置文件：`src/content/rife-rt.js`（由 npm 包 `framegen@1.4.0` 的 `rt.js` 转为 classic script，仅去除 ES module 导出语法）
- 模型权重：`src/content/weights/rt_v7s.bin`、`src/content/weights/rt_v7s.json`
- 用途：帧插值（`frameInterpolation = rife`）
- 许可：MIT

```
MIT License

Copyright (c) 2026 Monzik Allen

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
```
