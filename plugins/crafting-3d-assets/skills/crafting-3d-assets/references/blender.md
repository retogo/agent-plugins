# Blender での進め方

## 接続する

次の順に、使えるものを選ぶ。

1. **Blender の MCP サーバー**：起動中の Blender を直接操作する。画面の状態を見ながら進められるので、最も確実。
2. **コマンドラインの Blender**：`blender -b scene.blend --python-exit-code 1 -P build.py`
3. **PyPI の `bpy`**：Blender 本体が無い環境で使う。`uv run --python 3.13 --with bpy python build.py`

既存の `.blend` を扱うときは、コピーに対して作業する。

## 部品を1つずつ組む

- 1回の呼び出しで作る部品は1つにする。名前は `leg_fl` のように役割で付ける。
- 単位はメートルにし、地面を Z = 0 に置く。
- スケールを適用してから、ベベルやマテリアルを付ける。未適用のスケールは、ベベルの幅と質感の大きさをゆがめる。
- 作ったらシーンデータを読み返し、寸法・形状・マテリアルを確かめる。画像だけで判断すると、数ミリの隙間を見落とす。

Blender の中では、検査スクリプトをモジュールとして読み込む。

```python
import sys
sys.path.insert(0, "<このスキルのディレクトリ>/scripts")
import check_scene
check_scene.check({"parts": {"leg_fl": {"size": [0.05, 0.05, 0.7]}}, "ignore": ["ground"]})
```

保存したファイルは、コマンドラインでも検査できる。

```bash
blender -b scene.blend --python-exit-code 2 -P <このスキルのディレクトリ>/scripts/check_scene.py -- --spec spec.json
```

正投影の参照と比べるときは、カメラの `type` を `ORTHO` にし、`scene.render.film_transparent = True` で描画して `silhouette` に渡す。

## 段階を適用する

[assets/blender_pipeline.py](../assets/blender_pipeline.py) を使う。動作を確認したのは Blender 5.3。

```python
import sys
sys.path.insert(0, "<このスキルのディレクトリ>/assets")
from blender_pipeline import QualityPipeline, add_wear

add_wear(bpy.data.materials["ground"], wetness=0.4, dirt=0.4, scale=2)
add_wear(bpy.data.materials["wood"], dirt=0.5, cavity=0.6)

quality = QualityPipeline(hdri="/path/to/night.exr", fog_density=0.02)
quality.render("out/before.png")
quality.set(environment=True)
quality.render("out/environment.png", camera=bpy.data.objects["cam_hero"])
quality.set_stage(1)
```

`QualityPipeline` は1つのシーンに1回だけ作る。設定できる項目は、ファイルの先頭の `DEFAULTS` にある。

| 効果          | 内容                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------ |
| `environment` | HDRI のワールド。`hdri` を省くと、物理ベースの空になる                                                             |
| `materials`   | オフの間は、全体を単色のマテリアルで上書きする。発光マテリアルも消えるので、照明には本物のライトも置く             |
| `contact`     | ライトの影。Cycles の影は形から計算されるので、接地の良し悪しは `check_scene.py` の隙間で決まる                    |
| `fog`         | シーンを囲む箱のボリューム。`fog_size` をシーンより大きくする。検査では `QualityFog` を `ignore` に書く             |
| `reflections` | 反射と透過の回数。水面の質感は `add_wear` の `wetness` で作る                                                      |
| `grading`     | AgX と `look`、`exposure`                                                                                          |
| `motion_blur` | 物とカメラの動きによるブラー。キーフレームが要る                                                                   |
| `bloom`       | コンポジットのグレア                                                                                               |
| `lens`        | レンズの歪みと色収差                                                                                               |
| `grain`       | フィルムグレイン。フレームごとに模様が変わる                                                                       |

- TAA にあたるものは、サンプル数とデノイズ。動画でちらつくときは `samples` を増やす。
- `add_wear` は、濡れ・汚れ・細かな凹凸の土台になる。錆の筋や角の摩耗など、場所に理由がある傷みは、マスクを塗るか部品の形に合わせて足す。
- Blender には、HDRI が `bpy.utils.resource_path('LOCAL')` の `datafiles/studiolights/world/` に入っている。確認用に使い、本番では参照に合うものを選ぶ。
- 古い版の Blender では `Scene.compositor_effects` が無い。`scene.compositing_node_group` か `scene.node_tree` で、同じノードを1本のツリーに組み、`mute` で切り替える。

## 描画の時間を抑える

- 途中の確認は `render(..., percentage=50)` と少ないサンプル数で行い、段階の最後だけ本番の設定で撮る。前後を比べる2枚は、同じ設定にそろえる。
- 霧は計算が重い。遠くの霞だけなら、`fog_density` を下げるか、Mist パスを合成して代用する。

## Three.js へ渡す

`bpy.ops.export_scene.gltf(filepath="asset.glb", export_apply=True)` で書き出す。ノイズなどのノードは GLB に入らないので、先に Base Color・Roughness・Normal を画像にベイクする。書き出した GLB も `check_scene.py` で検査する。
