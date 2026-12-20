use super::ConvertOptions;
use quick_xml::events::{BytesDecl, BytesEnd, BytesStart, BytesText, Event};
use quick_xml::{Reader as XmlReader, Writer as XmlWriter};
use serde_json::{Map, Value};
use std::collections::BTreeSet;
use std::fs;
use std::io::Cursor;
use std::path::Path;

const SUPPORTED_DATA_FORMATS: &[&str] = &["json", "yaml", "yml", "toml", "csv", "tsv", "xml"];

pub fn supports_pair(src: &str, dst: &str) -> bool {
    SUPPORTED_DATA_FORMATS.contains(&src) && SUPPORTED_DATA_FORMATS.contains(&dst)
}

fn delimiter_byte(src_or_opt: &str) -> u8 {
    match src_or_opt {
        ";" => b';',
        "\t" => b'\t',
        _ => b',',
    }
}

fn parse_csv_value(raw: &str, delim: u8) -> Result<Value, String> {
    let mut rdr = csv::ReaderBuilder::new()
        .delimiter(delim)
        .flexible(true)
        .from_reader(raw.as_bytes());

    let headers: Vec<String> = rdr
        .headers()
        .map_err(|e| format!("Errore intestazioni CSV: {}", e))?
        .iter()
        .map(|h| h.to_string())
        .collect();

    let mut rows = Vec::new();
    for rec in rdr.records() {
        let record = rec.map_err(|e| format!("Errore riga CSV: {}", e))?;
        let mut obj = Map::new();
        for (i, field) in record.iter().enumerate() {
            let key = headers
                .get(i)
                .cloned()
                .unwrap_or_else(|| format!("col_{}", i + 1));
            let val = parse_scalar_guess(field);
            obj.insert(key, val);
        }
        rows.push(Value::Object(obj));
    }
    Ok(Value::Array(rows))
}

fn parse_scalar_guess(s: &str) -> Value {
    let trimmed = s.trim();
    if trimmed.is_empty() {
        return Value::String(String::new());
    }
    if trimmed == "true" {
        return Value::Bool(true);
    }
    if trimmed == "false" {
        return Value::Bool(false);
    }
    if let Ok(i) = trimmed.parse::<i64>() {
        return Value::Number(i.into());
    }
    if let Ok(f) = trimmed.parse::<f64>() {
        if let Some(n) = serde_json::Number::from_f64(f) {
            return Value::Number(n);
        }
    }
    Value::String(s.to_string())
}

fn parse_xml_value(raw: &str) -> Result<Value, String> {
    let mut reader = XmlReader::from_str(raw);
    reader.config_mut().trim_text(true);

    struct XmlFrame {
        tag: String,
        children: Map<String, Value>,
        text: String,
    }

    let mut stack: Vec<XmlFrame> = Vec::new();
    let mut root: Option<Value> = None;

    let insert_child = |map: &mut Map<String, Value>, key: String, val: Value| {
        if let Some(existing) = map.get_mut(&key) {
            if let Value::Array(arr) = existing {
                arr.push(val);
            } else {
                let prev = existing.take();
                *existing = Value::Array(vec![prev, val]);
            }
        } else {
            map.insert(key, val);
        }
    };

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).to_string();
                let mut children = Map::new();
                for attr in e.attributes().flatten() {
                    let k = format!("@{}", String::from_utf8_lossy(attr.key.as_ref()));
                    let v = String::from_utf8_lossy(&attr.value).to_string();
                    children.insert(k, Value::String(v));
                }
                stack.push(XmlFrame {
                    tag,
                    children,
                    text: String::new(),
                });
            }
            Ok(Event::Empty(e)) => {
                let tag = String::from_utf8_lossy(e.name().as_ref()).to_string();
                let mut obj = Map::new();
                for attr in e.attributes().flatten() {
                    let k = format!("@{}", String::from_utf8_lossy(attr.key.as_ref()));
                    let v = String::from_utf8_lossy(&attr.value).to_string();
                    obj.insert(k, Value::String(v));
                }
                let val = if obj.is_empty() {
                    Value::Null
                } else {
                    Value::Object(obj)
                };
                if let Some(parent) = stack.last_mut() {
                    insert_child(&mut parent.children, tag, val);
                } else {
                    let mut r = Map::new();
                    r.insert(tag, val);
                    root = Some(Value::Object(r));
                }
            }
            Ok(Event::Text(e)) => {
                if let Some(frame) = stack.last_mut() {
                    let t = e
                        .unescape()
                        .map_err(|err| format!("Errore testo XML: {}", err))?
                        .to_string();
                    if !t.is_empty() {
                        frame.text.push_str(&t);
                    }
                }
            }
            Ok(Event::End(_)) => {
                if let Some(frame) = stack.pop() {
                    let val = if frame.children.is_empty() {
                        parse_scalar_guess(&frame.text)
                    } else {
                        let mut m = frame.children;
                        if !frame.text.is_empty() {
                            m.insert("#text".into(), Value::String(frame.text));
                        }
                        Value::Object(m)
                    };

                    if let Some(parent) = stack.last_mut() {
                        insert_child(&mut parent.children, frame.tag, val);
                    } else {
                        let mut r = Map::new();
                        r.insert(frame.tag, val);
                        root = Some(Value::Object(r));
                    }
                }
            }
            Ok(Event::Eof) => break,
            Err(e) => return Err(format!("Errore parsing XML: {}", e)),
            _ => {}
        }
    }

    root.ok_or_else(|| "File XML vuoto o non valido.".to_string())
}

fn serialize_csv(val: &Value, delim: u8) -> Result<String, String> {
    let rows: Vec<Map<String, Value>> = match val {
        Value::Array(arr) => arr
            .iter()
            .map(|item| match item {
                Value::Object(m) => m.clone(),
                other => {
                    let mut m = Map::new();
                    m.insert("value".into(), other.clone());
                    m
                }
            })
            .collect(),
        Value::Object(m) => {
            // If object contains a single array of objects (e.g. from XML/TOML wrapper), unwrap it
            if m.len() == 1 {
                if let Some(Value::Array(arr)) = m.values().next() {
                    arr.iter()
                        .map(|item| match item {
                            Value::Object(inner) => inner.clone(),
                            other => {
                                let mut single = Map::new();
                                single.insert("value".into(), other.clone());
                                single
                            }
                        })
                        .collect()
                } else {
                    vec![m.clone()]
                }
            } else {
                vec![m.clone()]
            }
        }
        other => {
            let mut m = Map::new();
            m.insert("value".into(), other.clone());
            vec![m]
        }
    };

    let mut header_set = BTreeSet::new();
    for row in &rows {
        for k in row.keys() {
            header_set.insert(k.clone());
        }
    }
    let headers: Vec<String> = header_set.into_iter().collect();

    let mut wtr = csv::WriterBuilder::new()
        .delimiter(delim)
        .from_writer(Vec::new());

    wtr.write_record(&headers)
        .map_err(|e| format!("Errore scrittura intestazioni CSV: {}", e))?;

    for row in &rows {
        let fields: Vec<String> = headers
            .iter()
            .map(|h| match row.get(h) {
                None | Some(Value::Null) => String::new(),
                Some(Value::String(s)) => s.clone(),
                Some(Value::Bool(b)) => b.to_string(),
                Some(Value::Number(n)) => n.to_string(),
                Some(complex) => serde_json::to_string(complex).unwrap_or_default(),
            })
            .collect();
        wtr.write_record(&fields)
            .map_err(|e| format!("Errore scrittura riga CSV: {}", e))?;
    }

    let bytes = wtr
        .into_inner()
        .map_err(|e| format!("Errore finalizzazione CSV: {}", e))?;
    String::from_utf8(bytes).map_err(|e| format!("Errore UTF-8 CSV: {}", e))
}

fn sanitize_xml_tag(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if cleaned.is_empty() || cleaned.chars().next().is_some_and(|c| c.is_ascii_digit()) {
        format!("item_{}", cleaned)
    } else {
        cleaned
    }
}

fn write_xml_node(writer: &mut XmlWriter<Cursor<Vec<u8>>>, tag: &str, val: &Value) -> Result<(), String> {
    let safe_tag = sanitize_xml_tag(tag);
    match val {
        Value::Array(arr) => {
            for item in arr {
                write_xml_node(writer, &safe_tag, item)?;
            }
        }
        Value::Object(map) => {
            writer
                .write_event(Event::Start(BytesStart::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
            for (k, v) in map {
                write_xml_node(writer, k, v)?;
            }
            writer
                .write_event(Event::End(BytesEnd::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
        }
        Value::Null => {
            writer
                .write_event(Event::Empty(BytesStart::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
        }
        Value::String(s) => {
            writer
                .write_event(Event::Start(BytesStart::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::Text(BytesText::new(s)))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::End(BytesEnd::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
        }
        Value::Bool(b) => {
            writer
                .write_event(Event::Start(BytesStart::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::Text(BytesText::new(&b.to_string())))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::End(BytesEnd::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
        }
        Value::Number(n) => {
            writer
                .write_event(Event::Start(BytesStart::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::Text(BytesText::new(&n.to_string())))
                .map_err(|e| e.to_string())?;
            writer
                .write_event(Event::End(BytesEnd::new(&safe_tag)))
                .map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

fn serialize_xml(val: &Value, pretty: bool) -> Result<String, String> {
    let mut writer = if pretty {
        XmlWriter::new_with_indent(Cursor::new(Vec::new()), b' ', 2)
    } else {
        XmlWriter::new(Cursor::new(Vec::new()))
    };

    writer
        .write_event(Event::Decl(BytesDecl::new("1.0", Some("UTF-8"), None)))
        .map_err(|e| e.to_string())?;

    match val {
        Value::Object(m) if m.len() == 1 => {
            if let Some((k, v)) = m.iter().next() {
                write_xml_node(&mut writer, k, v)?;
            }
        }
        Value::Array(arr) => {
            writer
                .write_event(Event::Start(BytesStart::new("root")))
                .map_err(|e| e.to_string())?;
            for item in arr {
                write_xml_node(&mut writer, "item", item)?;
            }
            writer
                .write_event(Event::End(BytesEnd::new("root")))
                .map_err(|e| e.to_string())?;
        }
        other => {
            write_xml_node(&mut writer, "root", other)?;
        }
    }

    let bytes = writer.into_inner().into_inner();
    String::from_utf8(bytes).map_err(|e| format!("Errore UTF-8 XML: {}", e))
}

fn sanitize_for_toml(val: &Value) -> Value {
    match val {
        Value::Null => Value::String(String::new()),
        Value::Array(arr) => Value::Array(arr.iter().map(sanitize_for_toml).collect()),
        Value::Object(m) => {
            let mut out = Map::new();
            for (k, v) in m {
                out.insert(k.clone(), sanitize_for_toml(v));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

pub fn convert_data(
    input_path: &Path,
    output_path: &Path,
    src_ext: &str,
    dst_ext: &str,
    options: &ConvertOptions,
) -> Result<(), String> {
    let raw = fs::read_to_string(input_path)
        .map_err(|e| format!("Impossibile leggere il file come testo UTF-8: {}", e))?;

    let value: Value = match src_ext {
        "json" => serde_json::from_str(&raw).map_err(|e| format!("JSON non valido: {}", e))?,
        "yaml" | "yml" => {
            serde_yaml::from_str(&raw).map_err(|e| format!("YAML non valido: {}", e))?
        }
        "toml" => toml::from_str(&raw).map_err(|e| format!("TOML non valido: {}", e))?,
        "csv" => {
            // Auto-detect semicolon if first line clearly uses ';' more than ','
            let first_line = raw.lines().next().unwrap_or("");
            let delim = if first_line.matches(';').count() > first_line.matches(',').count() {
                b';'
            } else {
                b','
            };
            parse_csv_value(&raw, delim)?
        }
        "tsv" => parse_csv_value(&raw, b'\t')?,
        "xml" => parse_xml_value(&raw)?,
        other => return Err(format!("Formato dati di origine non supportato: {}", other)),
    };

    let output_text = match dst_ext {
        "json" => {
            if options.data_pretty_print {
                serde_json::to_string_pretty(&value)
            } else {
                serde_json::to_string(&value)
            }
            .map_err(|e| format!("Errore serializzazione JSON: {}", e))?
        }
        "yaml" | "yml" => {
            serde_yaml::to_string(&value).map_err(|e| format!("Errore serializzazione YAML: {}", e))?
        }
        "toml" => {
            let clean = sanitize_for_toml(&value);
            let wrapped = match clean {
                Value::Object(_) => clean,
                other => {
                    let mut m = Map::new();
                    m.insert("items".into(), other);
                    Value::Object(m)
                }
            };
            if options.data_pretty_print {
                toml::to_string_pretty(&wrapped)
            } else {
                toml::to_string(&wrapped)
            }
            .map_err(|e| format!("Errore serializzazione TOML: {}", e))?
        }
        "csv" => serialize_csv(&value, delimiter_byte(&options.csv_delimiter))?,
        "tsv" => serialize_csv(&value, b'\t')?,
        "xml" => serialize_xml(&value, options.data_pretty_print)?,
        other => return Err(format!("Formato dati di destinazione non supportato: {}", other)),
    };

    fs::write(output_path, output_text)
        .map_err(|e| format!("Impossibile scrivere il file di output: {}", e))?;

    Ok(())
}
