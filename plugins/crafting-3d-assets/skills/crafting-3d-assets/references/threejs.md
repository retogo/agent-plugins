# Three.js での進め方

## パイプラインを組み込む

[assets/quality-pipeline.js](../assets/quality-pipeline.js) をプロジェクトにコピーして使う。効果①〜⑧を、名前で1つずつオン・オフできる。

```js
import * as THREE from 'three/webgpu';
import { createQualityPipeline } from './quality-pipeline.js';

const renderer = new THREE.WebGPURenderer({ antialias: true });
await renderer.init();

const quality = createQualityPipeline({ renderer, scene, camera, environment: hdri });
quality.set({ environment: true });      // 1つだけ切り替える
quality.setStage(1);                     // 段階1までをまとめて有効にする
quality.configure({ fogDensity: 0.03 }); // 値を変える
renderer.setAnimationLoop(() => quality.render());
```

- 動作を確認したのは three r188。ほかの版では、`node_modules/three/examples/jsm/tsl/display/` の各ファイルの先頭にある説明で引数を確かめる。この部分の API は版ごとに変わる。
- `WebGPURenderer` は、WebGPU が使えない端末では WebGL 2 で動く。
- 既存のプロジェクトが `WebGLRenderer` なら、`ShaderMaterial` と `onBeforeCompile` の有無を調べる。無ければ移行し、あれば TSL への書き換えが必要なことを伝えて、移行するかを選んでもらう。`WebGLRenderer` のまま進める場合は、`EffectComposer` に `GTAOPass`、`UnrealBloomPass`、`OutputPass` を並べ、速度を使う TAA とモーションブラーは対象外と報告する。`EffectComposer` に入れたパスは `enabled` で切り替える。
- React Three Fiber では、`<Canvas>` の `gl` で `WebGPURenderer` を返し、`useFrame` の優先度を 1 以上にして `quality.render()` を呼ぶ。

## 効果ごとの要点

| 効果          | シーン側の準備                                                                                                 | 主な設定                                      |
| ------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `environment` | `HDRLoader` か `EXRLoader` で読み、`mapping` を `EquirectangularReflectionMapping` にする                      | `environmentIntensity`                        |
| `materials`   | 完成したマテリアルを `mesh.userData.pbrMaterial` に入れる。オフのときは元のマテリアルに戻る                    | なし                                          |
| `contact`     | 主光源に `userData.contactShadow = true`、メッシュに `castShadow` と `receiveShadow` を付ける                  | `aoRadius`                                    |
| `fog`         | `fogColor` を地平線付近の背景色に合わせる                                                                      | `fogDensity`、`fogHeight`                     |
| `reflections` | 濡れた面のラフネスを下げる。`transparent` のマテリアルには効かない                                             | `reflectionDistance`                          |
| `grading`     | なし                                                                                                           | `exposure`、`saturation`、`shadowTint`、`highlightTint`、`grain` |
| `taa`         | なし                                                                                                           | なし                                          |
| `motionBlur`  | なし                                                                                                           | `motionBlurAmount`                            |
| `bloom`       | 光源の `emissiveIntensity` を 1 より大きくする                                                                 | `bloomStrength`、`bloomThreshold`             |

- HDRI は Poly Haven などの CC0 の素材を使う。入手できなければ、`RoomEnvironment` を `PMREMGenerator` で変換して使い、仮の環境光であることを報告する。
- カラーテクスチャの `colorSpace` は `SRGBColorSpace` にする。normal と roughness は既定のままにする。
- 接地影は、主光源の影と AO の組み合わせで作る。AO は環境光にだけかかるので、`environment` を先に入れる。
- 影の縞は `shadow.normalBias` を 0.02 前後で調整して消す。大きくしすぎると、影が物から離れて浮いて見える。影用カメラの範囲は、必要な大きさまで狭める。
- 反射は画面に写っているものだけを映す。画面の端で欠けて目立つ平らな水面には、`three/tsl` の `reflector()` を使う。
- 奥の細い物の消え方と動く物の残像は、`taa` を入れた後の連続フレームで確かめる。

## 撮影する

ページに、時刻とカメラを指定して描画する入口を用意する。実時間で動かすと、前後の比較に動きの差が混ざる。

```js
window.scene3d = {
  quality,
  useCamera(name) { /* 固定カメラの位置と向きを camera に写す */ },
  async renderAt(time, frames = 1) {
    updateScene(time); // すべてのアニメーションを time だけから計算する
    for (let i = 0; i < frames; i++) {
      await new Promise(requestAnimationFrame);
      quality.render();
    }
  },
};
```

撮影の間は、通常の描画ループを止める。`frames` は、`taa` か `reflections` がオンなら 16 以上にする。過去のフレームを使うため、最初の数フレームは安定しない。

```js
const { chromium } = require('playwright');
const browser = await chromium.launch({ args: ['--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
page.on('console', (message) => message.type() === 'error' && console.error(message.text()));
await page.goto(url);
await page.waitForFunction(() => window.scene3d);
for (const name of ['wide', 'hero', 'side']) {
  await page.evaluate((n) => scene3d.useCamera(n), name);
  await page.evaluate(() => scene3d.renderAt(0, 16));
  await page.screenshot({ path: `stage1_${name}.png` });
}
```

- ちらつきは、`renderAt(0, 1)` を続けて呼び、同じ時刻の連続フレームで測る。
- モーションブラーは、`renderAt(0)`、`renderAt(1 / 60)` のように時刻を進めて撮る。
- ヘッドレスのブラウザは CPU で描画することが多い。画質の確認には使えるが、フレームレートの根拠にはならない。

## 重いとき

効果を1つずつオフにして、実機で差を測り、負荷の大きいものから軽くする。

1. `renderer.setPixelRatio()` の上限を 1.5 にする。
2. `quality.configure({ resolutionScale: 0.5 })` で、AO と反射の解像度を半分にする。
3. 影を落とす光源を主光源だけにし、`shadow.mapSize` を下げる。
4. 同じ形の繰り返しを `InstancedMesh` にまとめる。
