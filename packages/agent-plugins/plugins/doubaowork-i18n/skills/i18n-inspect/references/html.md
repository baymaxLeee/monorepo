# HTML 报告

按问题结构生成静态、独立可读的 HTML。使用 UTF-8，设置与报告语言一致的 `lang`。每项使用一个 `article`，标题加粗，下面依次放描述、根因、截图证据、修复建议。将页面文字作为文本转义。预览限制脚本和外部请求，使用内联样式和原生 HTML，不加入依赖脚本的筛选、灯箱或打印按钮。

优先把报告放在工作区根目录，通过 `./screenshots/实际文件名.png` 复用已发布图片。若指定了目录，按报告所在目录重新计算每个相对路径。跨轮导出沿用原截图的真实文件名。不要猜测文件名、复制截图、写入本机绝对路径、临时预览地址或图片编码。

下面是 `reports/check.html` 引用工作区 `screenshots/` 的示例。使用有实际 src 的 img，配对图片宽屏并排、窄屏换行，保留完整画面。没有基线时只放已有证据。

```html
<style>
  .evidence { display: flex; flex-wrap: wrap; gap: 1rem; }
  .evidence figure { margin: 0; flex: 1 1 20rem; min-width: 0; }
  .evidence img { display: block; width: 100%; height: auto; }
</style>
<div class="evidence">
  <figure>
    <img src="../screenshots/en.png" alt="英文确认按钮被遮挡">
    <figcaption>English · 说明文字盖住确认按钮</figcaption>
  </figure>
  <figure>
    <img src="../screenshots/zh.png" alt="中文按钮可点击">
    <figcaption>中文 · 取消和确定都能点击</figcaption>
  </figure>
</div>
```

交付前检查每个 img 的 src 与实际发布路径一致。文件存在只能证明路径正确。未在目标预览中确认加载成功时不要声称图片显示正常。
