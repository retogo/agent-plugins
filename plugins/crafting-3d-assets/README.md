# crafting-3d-assets

Three.js / WebGL や Blender で 3D アセットやシーンを作り、安っぽい CG に見えない品質まで段階的に引き上げるスキルです。

- 作業の前に、参照画像と数値の合格基準を決めます。
- 部品を1つずつ組み、寸法・部品間の隙間・三角形数を検査します。
- レンダリングの改善は3段階に分け、同じカメラの前後画像を見せて承認を得てから次へ進みます。すべての効果をオン・オフできます。
- 制作の経緯を知らない批評役に画像だけを見せ、指摘をもとにもう一周改善します。

手順は [SKILL.md](skills/crafting-3d-assets/SKILL.md) を参照してください。

## 必要なもの

- [uv](https://docs.astral.sh/uv/)：検査スクリプトの実行に使います。
- Three.js の場合：`WebGPURenderer` を使うプロジェクト。同梱のパイプラインは r188 で動作を確認しています。
- Blender の場合：Blender 5.3。Blender 本体がない環境では、PyPI の `bpy` で代用できます。

## テスト

```bash
uv run --with numpy --with pillow python tests/test_image_metrics.py
uv run --python 3.13 --with bpy --with numpy python tests/test_check_scene.py
```
