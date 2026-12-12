import ExpoModulesCore
import UIKit

enum LatheComposerClipboard {
  static let fragmentType = "app.lathe.context-fragment"

  // Pasted thread links become chips in JS; packages/shared/src/threadLinks.ts parses them.
  static func hasThreadLink(_ text: String) -> Bool {
    text.contains("lathe-thread://v2/") || text.contains("https://app.lathe.codes/threads/")
  }

  private static func filteredFragment(for text: String, fragment: String) -> (encoded: Data, attribute: String)? {
    guard let data = fragment.data(using: .utf8),
          var payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let records = payload["records"] as? [[String: Any]] else {
      return nil
    }
    var selected = records.filter { record in
      guard let id = record["contextId"] as? String else { return false }
      return text.contains("/\(id))")
    }
    let screenshots = Set(selected.compactMap { $0["screenshotContextId"] as? String })
    selected.append(contentsOf: records.filter { screenshots.contains($0["contextId"] as? String ?? "") && !text.contains("/\($0["contextId"] as? String ?? ""))") })
    payload["records"] = selected
    guard !selected.isEmpty,
          let encoded = try? JSONSerialization.data(withJSONObject: payload),
          let raw = String(data: encoded, encoding: .utf8) else {
      return nil
    }
    let attribute = raw.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
    return (encoded: encoded, attribute: attribute)
  }

  private static func hasContextFragmentAttribute(_ html: String) -> Bool {
    html.range(
      of: #"^(?:\s*<!DOCTYPE[^>]*>)?\s*<(?:html|div|pre)\b[^>]*\bdata-t3-context-fragment=(?:"[^"]+"|'[^']+')"#,
      options: [.regularExpression, .caseInsensitive]
    ) != nil
  }

  private static func htmlWithFragment(_ existingHtml: String?, text: String, attribute: String) -> Data {
    if let html = existingHtml, !html.isEmpty {
      if hasContextFragmentAttribute(html) {
        return Data(html.utf8)
      }
      if let range = html.range(of: #"<html(?=[\s>])"#, options: [.regularExpression, .caseInsensitive]) {
        var updated = html
        updated.replaceSubrange(range, with: "\(html[range]) data-t3-context-fragment=\"\(attribute)\"")
        return Data(updated.utf8)
      }
      return Data("<div data-t3-context-fragment=\"\(attribute)\">\(html)</div>".utf8)
    }
    let escaped = text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: ">", with: "&gt;")
    return Data("<pre data-t3-context-fragment=\"\(attribute)\">\(escaped)</pre>".utf8)
  }

  static func write(text: String, fragment: String) {
    var items: [String: Any] = ["public.utf8-plain-text": text]
    if let filtered = filteredFragment(for: text, fragment: fragment) {
      items[fragmentType] = filtered.encoded
      items["public.html"] = htmlWithFragment(nil, text: text, attribute: filtered.attribute)
    }
    UIPasteboard.general.items = [items]
  }

  static func attach(text: String, fragment: String, expectedText: String? = nil) {
    guard let filtered = filteredFragment(for: text, fragment: fragment) else { return }
    let board = UIPasteboard.general
    guard board.string == (expectedText ?? text) else { return }
    var items = board.items.first ?? ["public.utf8-plain-text": text]
    items["public.utf8-plain-text"] = text
    let existingHtml: String?
    if let htmlData = items["public.html"] as? Data {
      existingHtml = String(data: htmlData, encoding: .utf8)
    } else if let htmlString = items["public.html"] as? String {
      existingHtml = htmlString
    } else {
      existingHtml = nil
    }
    items[fragmentType] = filtered.encoded
    items["public.html"] = htmlWithFragment(existingHtml, text: text, attribute: filtered.attribute)
    board.items = [items]
  }

  static func read() -> [String: String] {
    let board = UIPasteboard.general
    return [
      "text": board.string ?? "",
      "fragment": board.data(forPasteboardType: fragmentType).flatMap { String(data: $0, encoding: .utf8) } ?? "",
      "html": board.data(forPasteboardType: "public.html").flatMap { String(data: $0, encoding: .utf8) } ?? "",
    ]
  }
}

@ExpoModule("LatheComposerEditor")
public class LatheComposerEditorModule: Module {
  // UIPasteboard is main-thread only, so the member is main-actor isolated.
  @JS
  @MainActor
  func writeContextClipboard(text: String, fragment: String) async {
    LatheComposerClipboard.write(text: text, fragment: fragment)
  }

  @JS
  @MainActor
  func attachContextClipboard(text: String, fragment: String, expectedText: String?) async {
    LatheComposerClipboard.attach(text: text, fragment: fragment, expectedText: expectedText)
  }

  public func definition() -> ModuleDefinition {
    View(LatheComposerEditorView.self) {
      Prop("controlledDocumentJson") { (view: LatheComposerEditorView, documentJson: String) in
        view.setControlledDocumentJson(documentJson)
      }
      Prop("themeJson") { (view: LatheComposerEditorView, themeJson: String) in
        view.setThemeJson(themeJson)
      }
      Prop("clipboardFragment") { (view: LatheComposerEditorView, fragment: String) in
        view.setClipboardFragment(fragment)
      }
      Prop("placeholder") { (view: LatheComposerEditorView, placeholder: String) in
        view.setPlaceholder(placeholder)
      }
      Prop("placeholderHint") { (view: LatheComposerEditorView, placeholderHint: String) in
        view.setPlaceholderHint(placeholderHint)
      }
      Prop("fontFamily") { (view: LatheComposerEditorView, fontFamily: String) in
        view.setFontFamily(fontFamily)
      }
      Prop("fontSize") { (view: LatheComposerEditorView, fontSize: Double) in
        view.setFontSize(CGFloat(fontSize))
      }
      Prop("lineHeight") { (view: LatheComposerEditorView, lineHeight: Double) in
        view.setLineHeight(CGFloat(lineHeight))
      }
      Prop("contentInsetVertical") { (view: LatheComposerEditorView, contentInsetVertical: Double) in
        view.setContentInsetVertical(CGFloat(contentInsetVertical))
      }
      Prop("editable") { (view: LatheComposerEditorView, editable: Bool) in
        view.setEditable(editable)
      }
      Prop("readOnly") { (view: LatheComposerEditorView, readOnly: Bool) in
        view.setReadOnly(readOnly)
      }
      Prop("scrollEnabled") { (view: LatheComposerEditorView, scrollEnabled: Bool) in
        view.setScrollEnabled(scrollEnabled)
      }
      Prop("autoFocus") { (view: LatheComposerEditorView, autoFocus: Bool) in
        view.setAutoFocus(autoFocus)
      }
      Prop("autoCorrect") { (view: LatheComposerEditorView, autoCorrect: Bool) in
        view.setAutoCorrect(autoCorrect)
      }
      Prop("spellCheck") { (view: LatheComposerEditorView, spellCheck: Bool) in
        view.setSpellCheck(spellCheck)
      }
      Prop("submitTitle") { (view: LatheComposerEditorView, title: String) in
        view.setSubmitTitle(title)
      }
      Prop("alternateSubmitTitle") { (view: LatheComposerEditorView, title: String) in
        view.setAlternateSubmitTitle(title)
      }
      Prop("enterBehavior") { (view: LatheComposerEditorView, behavior: String) in
        view.setEnterBehavior(behavior)
      }
      Prop("textPasteThresholdBytes") { (view: LatheComposerEditorView, threshold: Int) in
        view.setTextPasteThresholdBytes(threshold)
      }
      Prop("maxInputChars") { (view: LatheComposerEditorView, maxInputChars: Int) in
        view.setMaxInputChars(maxInputChars)
      }

      Events(
        "onComposerChange",
        "onComposerSelectionChange",
        "onComposerFocus",
        "onComposerBlur",
        "onComposerSubmit",
        "onComposerPasteImages",
        "onComposerPasteImagesPending",
        "onComposerContextPress",
        "onComposerPasteContext",
        "onComposerPasteText",
        "onComposerContentSizeChange"
      )

      AsyncFunction("focus") { (view: LatheComposerEditorView) in
        view.focusEditor()
      }
      AsyncFunction("blur") { (view: LatheComposerEditorView) in
        view.blurEditor()
      }
      AsyncFunction("setSelection") { (view: LatheComposerEditorView, start: Int, end: Int) in
        view.setSelection(start: start, end: end)
      }
      AsyncFunction("readState") { (view: LatheComposerEditorView) -> [String: Any] in
        view.readState()
      }
    }
  }
}
