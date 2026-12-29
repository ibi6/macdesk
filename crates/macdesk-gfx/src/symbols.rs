//! Shared UI symbols. Sources and licenses are vendored alongside the project.
//! Cache keys contain only the symbol, independent of color and display scale.
mod data;

use std::collections::HashMap;
use windows::Win32::Graphics::Direct2D::Common::{
    D2D1_BEZIER_SEGMENT, D2D1_FIGURE_BEGIN_HOLLOW, D2D1_FIGURE_END_CLOSED, D2D1_FIGURE_END_OPEN,
};
use windows::Win32::Graphics::Direct2D::{
    D2D1_CAP_STYLE_ROUND, D2D1_LINE_JOIN_ROUND, D2D1_STROKE_STYLE_PROPERTIES, ID2D1Factory,
    ID2D1Factory1, ID2D1PathGeometry, ID2D1StrokeStyle,
};
use windows_numerics::Vector2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Symbol {
    Command,
    Launchpad,
    Stage,
    Settings,
    Controls,
    Wallpaper,
    Dock,
    MenuBar,
    Island,
    Widgets,
    Keyboard,
    Updates,
    Logs,
    Compatibility,
    Statistics,
    Display,
    Search,
    Bell,
    Tray,
}

enum Op {
    Move(f32, f32),
    Line(f32, f32),
    Curve(f32, f32, f32, f32, f32, f32),
    Close,
    End,
}

#[derive(Default)]
pub(crate) struct SymbolCache {
    paths: HashMap<Symbol, ID2D1PathGeometry>,
    stroke: Option<ID2D1StrokeStyle>,
}

impl SymbolCache {
    pub(crate) fn get(
        &mut self,
        factory: &ID2D1Factory1,
        symbol: Symbol,
    ) -> windows::core::Result<(ID2D1PathGeometry, ID2D1StrokeStyle)> {
        unsafe {
            if self.stroke.is_none() {
                self.stroke = Some(ID2D1Factory::CreateStrokeStyle(
                    factory,
                    &D2D1_STROKE_STYLE_PROPERTIES {
                        startCap: D2D1_CAP_STYLE_ROUND,
                        endCap: D2D1_CAP_STYLE_ROUND,
                        dashCap: D2D1_CAP_STYLE_ROUND,
                        lineJoin: D2D1_LINE_JOIN_ROUND,
                        ..Default::default()
                    },
                    None,
                )?);
            }
            if !self.paths.contains_key(&symbol) {
                let geometry = ID2D1Factory::CreatePathGeometry(factory)?;
                let sink = geometry.Open()?;
                for op in data::path(symbol) {
                    match *op {
                        Op::Move(x, y) => {
                            sink.BeginFigure(Vector2 { X: x, Y: y }, D2D1_FIGURE_BEGIN_HOLLOW)
                        }
                        Op::Line(x, y) => sink.AddLine(Vector2 { X: x, Y: y }),
                        Op::Curve(x1, y1, x2, y2, x, y) => sink.AddBezier(&D2D1_BEZIER_SEGMENT {
                            point1: Vector2 { X: x1, Y: y1 },
                            point2: Vector2 { X: x2, Y: y2 },
                            point3: Vector2 { X: x, Y: y },
                        }),
                        Op::Close => sink.EndFigure(D2D1_FIGURE_END_CLOSED),
                        Op::End => sink.EndFigure(D2D1_FIGURE_END_OPEN),
                    }
                }
                sink.Close()?;
                self.paths.insert(symbol, geometry);
            }
            Ok((
                self.paths[&symbol].clone(),
                self.stroke.as_ref().unwrap().clone(),
            ))
        }
    }
}

#[cfg(test)]
pub(crate) const ALL: [Symbol; 19] = [
    Symbol::Command,
    Symbol::Launchpad,
    Symbol::Stage,
    Symbol::Settings,
    Symbol::Controls,
    Symbol::Wallpaper,
    Symbol::Dock,
    Symbol::MenuBar,
    Symbol::Island,
    Symbol::Widgets,
    Symbol::Keyboard,
    Symbol::Updates,
    Symbol::Logs,
    Symbol::Compatibility,
    Symbol::Statistics,
    Symbol::Display,
    Symbol::Search,
    Symbol::Bell,
    Symbol::Tray,
];

#[cfg(test)]
mod tests {
    use super::*;
    use windows::core::Interface;

    #[test]
    fn paths_fit_the_viewbox_and_cache_is_independent_of_display_style() -> anyhow::Result<()> {
        let gpu = crate::GpuDevice::new_with_mode(crate::RendererMode::Warp)?;
        let mut cache = SymbolCache::default();
        for symbol in ALL {
            let (first, stroke) = cache.get(&gpu.d2d_factory, symbol)?;
            let bounds = unsafe { first.GetWidenedBounds(2.0, &stroke, None, 0.01)? };
            assert!(
                bounds.left >= 0.0
                    && bounds.top >= 0.0
                    && bounds.right <= 24.0
                    && bounds.bottom <= 24.0
                    && bounds.right > bounds.left
                    && bounds.bottom > bounds.top,
                "invalid {symbol:?} bounds: {bounds:?}"
            );
            for _ in 0..40 {
                let (again, _) = cache.get(&gpu.d2d_factory, symbol)?;
                assert_eq!(first.as_raw(), again.as_raw());
            }
        }
        assert_eq!(cache.paths.len(), ALL.len());
        Ok(())
    }
}
