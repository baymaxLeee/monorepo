# 文件预览

PDF 与 XMind 通过[独立子路径](../../../../docs/ADR/frontend.md#包与运行时)按需加载。PDF 只挂载可见页和缩略图窗口。缩放、旋转后重算偏移，虚拟页卸载不丢跨页选择。

改翻页、测量或高亮时用[大文件窗口测试](src/PdfPreviewer/components/PreviewerWindowing.test.tsx)覆盖滚动与失效。
