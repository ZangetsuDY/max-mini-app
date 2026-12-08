const ns = "http://schemas.openxmlformats.org";
const rel = ns + "/officeDocument/2006/relationships";
const chart = ns + "/drawingml/2006/chart";
function relationship(type, target) {
  return `<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`;
}
function rich(text) {
  return `<c:title><c:tx><c:rich><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>${text}</a:t></a:r></a:p></c:rich></c:tx><c:overlay val="0"/></c:title>`;
}

export function avrChart(trends) {
  function series(index, kind, col, label, color) {
    const values = trends.map((r, i) => `<c:pt idx="${i}"><c:v>${r[kind].open}</c:v></c:pt>`).join("");
    const range = (letter) => "'Динамика'!$" + letter + "$6:$" + letter + "$" + (trends.length + 5);
    return `<c:ser><c:idx val="${index}"/><c:order val="${index}"/><c:tx><c:v>${label}</c:v></c:tx>
      <c:spPr><a:ln w="28575"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:ln></c:spPr>
      <c:marker><c:symbol val="${trends.length > 100 ? "none" : "circle"}"/><c:size val="5"/></c:marker>
      <c:cat><c:numRef><c:f>${range("A")}</c:f></c:numRef></c:cat>
      <c:val><c:numRef><c:f>${range(col)}</c:f><c:numCache><c:formatCode>0</c:formatCode><c:ptCount val="${trends.length}"/>${values}</c:numCache></c:numRef></c:val></c:ser>`;
  }
  const axes = `<c:catAx><c:axId val="1"/><c:scaling><c:orientation val="minMax"/></c:scaling><c:axPos val="b"/>${rich("Номер отчёта по времени публикации")}<c:tickLblPos val="nextTo"/><c:crossAx val="2"/><c:crosses val="autoZero"/></c:catAx>
    <c:valAx><c:axId val="2"/><c:scaling><c:orientation val="minMax"/><c:min val="0"/></c:scaling><c:axPos val="l"/><c:majorGridlines/><c:numFmt formatCode="0" sourceLinked="0"/><c:crossAx val="1"/><c:crosses val="autoZero"/></c:valAx>`;
  const chartXml = `<c:chartSpace xmlns:c="${chart}" xmlns:a="${ns}/drawingml/2006/main"><c:lang val="ru-RU"/><c:chart>${rich("Без факта включения по отчётам")}<c:plotArea><c:layout/><c:lineChart><c:grouping val="standard"/>${series(0, "low", "D", "6–20 кВ", "007B8B")}${series(1, "high", "F", "35–110 кВ", "CD6B31")}<c:axId val="1"/><c:axId val="2"/></c:lineChart>${axes}</c:plotArea><c:legend><c:legendPos val="b"/><c:layout/></c:legend><c:plotVisOnly val="1"/></c:chart></c:chartSpace>`;
  const drawing = `<xdr:wsDr xmlns:xdr="${ns}/drawingml/2006/spreadsheetDrawing" xmlns:a="${ns}/drawingml/2006/main" xmlns:r="${rel}"><xdr:oneCellAnchor><xdr:from><xdr:col>0</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>15</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="6858000" cy="3200400"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="1" name="Динамика АВР"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="${chart}"><c:chart xmlns:c="${chart}" r:id="rId1"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:oneCellAnchor></xdr:wsDr>`;
  return {
    overrides:
      '<Override PartName="/xl/charts/chart1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawingml.chart+xml"/><Override PartName="/xl/drawings/drawing1.xml" ContentType="application/vnd.openxmlformats-officedocument.drawing+xml"/>',
    parts: [
      { name: "xl/charts/chart1.xml", data: chartXml },
      { name: "xl/drawings/drawing1.xml", data: drawing },
      {
        name: "xl/worksheets/_rels/sheet1.xml.rels",
        data: relationship("drawing", "../drawings/drawing1.xml"),
      },
      { name: "xl/drawings/_rels/drawing1.xml.rels", data: relationship("chart", "../charts/chart1.xml") },
    ],
  };
}
