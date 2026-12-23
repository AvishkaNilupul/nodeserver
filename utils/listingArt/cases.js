"use strict";

// Original illustrations. Draw inside <g transform="translate(x y) scale(k)">.
// Bounds are 240 by 156. Each finish can appear once per SVG.
const finishes = {
  legendary: ["#fffbd6", "#ffe599", "#ffbd38", "#e68612", "#9e4a04", "#542704", "#261808"],
  rare: ["#edffff", "#a3edff", "#4fbfff", "#1d80cc", "#105599", "#13335a", "#08162a"],
  common: ["#f7ffef", "#d9e6d8", "#aab6a5", "#7e8b81", "#4f5d56", "#303934", "#171f1c"],
};

function caseArt(tier) {
  if (!Object.hasOwn(finishes, tier)) throw new RangeError("Unknown case tier");
  const [spec, light, tint, paint, low, shade, core] = finishes[tier];
  const id = (name) => "cargo-" + tier + "-" + name;
  const fill = (name) => "url(#" + id(name) + ")";
  const steel = "#101416",
    edge = "#030509",
    rim = "#839093";
  const gradient = (name, stops, x = 0, y = 1) =>
    '<linearGradient id="' +
    id(name) +
    '" x2="' +
    x +
    '" y2="' +
    y +
    '">' +
    stops.map(([p, c]) => '<stop offset="' + p + '%" stop-color="' + c + '"/>').join("") +
    "</linearGradient>";
  const path = (d, color, attrs = "") => '<path d="' + d + '" fill="' + color + '" ' + attrs + "/>";
  const move = (x, y, contents) => '<g transform="translate(' + x + " " + y + ')">' + contents + "</g>";
  const frontRib = (x) =>
    move(
      x,
      0,
      path("M0 1h10l2 4v18H0zM0 31h11v49l2 5v7H0z", fill("rib")) +
        path("M10 1l3 4v18h-3zM10 31h3v48l2 5v8h-3l-2-8z", low) +
        path("M0 0h10v2H0zM0 31h10v2H0zM1 34h1v40H1z", light) +
        path("M0 84h13v7l-2 3H0z", fill("hardware")),
    );
  const clasp = (x) =>
    move(
      x,
      0,
      path("M-3 11H22v32l-4 6H0l-3-4z", shade) +
        path("M-1 8H19l2 3v29l-4 6H2l-4-5V11z", edge) +
        path("M0 10h19v22l-3 7H3l-3-7z", fill("hardware")) +
        path("M0 10h2v20H0zM17 10h2v20h-2z", rim) +
        path("M4 14h11v9H4zM4 26h11v6H4z", edge) +
        path("M0 7h19v6H0zM1 29h17v7H1z", fill("steel")) +
        path("M0 7h19v1H0zM4 38h11v2H4z", light) +
        path("M2 42h15l-2 2H4z", "#414746"),
    );
  const crown = (x) =>
    move(
      x,
      0,
      path("M0 0v97l2 3h9V0z", low) +
        path("M0 1v97l3 2h6V1z", fill("crown")) +
        path("M0 0v97h2V1h7v-1z", spec),
    );
  const sideRib = (x) =>
    move(
      x,
      0,
      path("M0 1h7l4 5v18H0zM0 31h10v59H0z", fill("side")) +
        path("M0 1h3v22H0zM0 31h3v56H0z", paint) +
        path("M1 85h10v8H1z", steel),
    );

  return `<g>
<defs>
 ${gradient(
   "lid",
   [
     [0, spec],
     [17, light],
     [45, tint],
     [69, light],
     [100, paint],
   ],
   0.85,
   0.6,
 )}
 ${gradient(
   "crown",
   [
     [0, light],
     [51, spec],
     [89, light],
     [100, tint],
   ],
   0.6,
   0.95,
 )}
 ${gradient(
   "face",
   [
     [0, tint],
     [50, paint],
     [92, low],
     [100, shade],
   ],
   0.28,
   1,
 )}
 ${gradient(
   "case",
   [
     [0, light],
     [15, tint],
     [86, paint],
     [100, low],
   ],
   0.9,
   0.5,
 )}
 ${gradient(
   "rib",
   [
     [0, light],
     [19, tint],
     [70, paint],
     [91, tint],
     [100, low],
   ],
   1,
   0,
 )}
 ${gradient(
   "side",
   [
     [0, low],
     [45, shade],
     [97, core],
   ],
   0.38,
   1,
 )}
 ${gradient("hardware", [
   [0, "#555f60"],
   [12, "#2d3335"],
   [42, "#131718"],
   [82, "#353a3b"],
   [100, "#070a0d"],
 ])}
 ${gradient("steel", [
   [0, "#d7dedb"],
   [15, "#8c9695"],
   [46, "#495051"],
   [55, "#2c3132"],
   [75, "#6a7170"],
   [100, "#212628"],
 ])}
</defs>
<path fill="#000" opacity=".42" d="M4 130l60-27 173 24-55 27z"/>
<path fill="${edge}" d="M7 33 58 5l5-1 163 20 7 5v86l-3 6-48 29-9 1L12 130l-5-6z"/>
<!-- End panel -->
<g transform="matrix(.52 -.26 0 1 178 53)">
 ${path("M0 0H95l5 4v82l-5 6H0z", fill("side"))}
 ${path("M0 1h95l4 6v15H0z", low)}
 ${path("M0 1h95v2H0zM0 30h98v2H0z", paint)}
 ${path("M0 23h100v7H0z", edge)}
 ${path("M18 41h58l4 5v23l-5 5H21l-4-6z", core)}
 ${path("M20 42h57v3H20zM23 70h50v3H23z", low)}
 ${path("M26 49h45v14H26z", steel)}
 ${path("M29 49h39v2H29zM29 54h39v2H29zM29 59h39v2H29z", "#434b49")}
 ${sideRib(7)}${sideRib(80)}
 ${path("M94 0h5v23h-5zM94 29h6v55h-6zM0 83h12v11H0z", steel)}
 ${path("M98 4h2v17h-2zM98 30h2v37h-2z", light)}
</g>
<!-- Front panel -->
<g transform="matrix(1 .125 0 1 10 32)">
 ${path("M0 0h168v89l-4 4H4l-4-5z", fill("face"))}
 ${path("M0 0h168v23H0z", fill("case"))}
 ${path("M0 1h168v2H0zM1 30h166v2H1z", light)}
 ${path("M0 21h168v9H0zM3 88h162v5H3z", steel)}
 ${path("M0 23h168v4H0zM0 85h168v3H0z", edge)}
 ${path("M0 29h168v1H0z", "#87928d")}
 ${path("M13 49h23v29l-3 4H13zM132 49h23v33h-21l-2-4z", fill("case"))}
 ${path("M18 56h13v19H18zM137 56h13v19h-13z", low)}
 ${path("M18 57h13v2H18zM137 57h13v2h-13z", light)}
 ${path("M51 8h66v10H51z", low)}
 ${path("M51 8h66v1H51zM51 17h66v2H51z", light)}
 ${path("M55 11h58v4H55z", shade)}
 ${frontRib(1)}${frontRib(37)}${frontRib(118)}${frontRib(155)}
 ${clasp(15)}${clasp(134)}
 ${path("M52 39h64v37l-5 5H57l-5-5z", low)}
 ${path("M53 39h62v32l-5 5H58l-5-5z", shade)}
 ${path("M56 42h56v24l-5 6H61l-5-6z", paint)}
 ${path("M62 44h44v18H62z", low)}
 ${path("M51 36h15v20H51zM102 36h15v20h-15z", fill("hardware"))}
 ${path("M51 38h15v4H51zM102 38h15v4h-15z", fill("steel"))}
 ${path("M54 44h10v16h40V44h10v19l-7 8H61l-7-8z", edge)}
 ${path("M56 45h6v18h44V45h6v18l-5 5H61l-5-5z", fill("hardware"))}
 ${path("M56 45h2v17h-2zM106 45h2v17h-2zM64 60h40v2H64z", rim)}
 ${path("M69 64h30v2H69z", "#16191a")}
 ${path("M1 0h12v7H5v11H0zM155 0h13v17h-5V7h-8zM0 77h7v7h6v9H4l-4-4zM155 84h7v-7h6v13l-4 3h-9z", steel)}
 ${path("M0 1h12v1H0zM156 1h11v1h-11zM0 78h2v9H0zM156 85h10v1h-10z", rim)}
</g>
<!-- Lid -->
<g transform="matrix(1 .125 .52 -.26 10 32)">
 ${path("M0 0H168V96l-4 4H4l-4-4z", fill("lid"))}
 ${path("M12 9H156V92H12z", paint)}
 ${path("M14 9H154V88H14z", fill("lid"))}
 ${path("M50 14h68v70H50z", low)}
 ${path("M52 14h64v65H52z", tint)}
 ${path("M54 17h60v58H54z", fill("lid"))}
 ${path("M60 26h48v37H60z", shade)}
 ${path("M61 27h46v32H61z", fill("side"))}
 ${path("M63 32h11l6 21H69zM79 32h11l6 21H85zM95 32h9v21h-3z", light)}
 ${path("M16 14h19v56l-4 8H16zM133 14h19v64h-16l-3-8z", paint)}
 ${path("M17 14h16v53l-3 6H17zM134 14h16v59h-13l-3-6z", fill("lid"))}
 ${crown(2)}${crown(38)}${crown(119)}${crown(156)}
 ${path("M0 0h13v15H5v11H0zM155 0h13v26h-6V14h-7zM0 82h12v18H4l-4-4zM156 82h12v14l-4 4h-8z", fill("hardware"))}
 ${path("M2 4h8v3H2zM158 4h8v3h-8zM14 95h140v4H14z", spec)}
</g>
</g>`;
}
module.exports = { caseArt };
