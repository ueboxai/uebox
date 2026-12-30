#include "UAL_UiCommands.h"

#include "UAL_AgentUndo.h"
#include "UAL_CommandUtils.h"

#if PLATFORM_WINDOWS
#include "Windows/WindowsHWrapper.h"
#endif

#include "Async/Async.h"
#include "Containers/BackgroundableTicker.h"
#include "Containers/Ticker.h"
#include "EdGraph/EdGraph.h"
#include "EdGraph/EdGraphNode.h"
#include "EdGraph/EdGraphPin.h"
#include "EdGraph/EdGraphSchema.h"
#include "Editor.h"
#include "Editor/EditorPerformanceSettings.h"
#include "Editor/Transactor.h"
#include "Components/ActorComponent.h"
#include "EngineUtils.h"
#include "Framework/Application/IInputProcessor.h"
#include "Framework/Application/IMenu.h"
#include "Framework/Application/SlateApplication.h"
#include "Framework/Application/SlateUser.h"
#include "Framework/Docking/TabManager.h"
#include "GameFramework/Actor.h"
#include "GenericPlatform/GenericApplication.h"
#include "GenericPlatform/GenericWindow.h"
#include "GenericPlatform/ICursor.h"
#include "GraphEditor.h"
#include "HAL/IConsoleManager.h"
#include "Layout/ArrangedChildren.h"
#include "IDetailsView.h"
#include "LevelEditorViewport.h"
#include "Input/Events.h"
#include "Input/HittestGrid.h"
#include "Layout/WidgetPath.h"
#include "Misc/CoreDelegates.h"
#include "ObjectEditorUtils.h"
#include "PropertyPath.h"
#include "SGraphNode.h"
#include "SGraphPanel.h"
#include "SGraphPin.h"
#include "UObject/UnrealType.h"
#include "Widgets/Docking/SDockTab.h"
#include "Widgets/IToolTip.h"
#include "Widgets/Input/SButton.h"
#include "Widgets/Input/SCheckBox.h"
#include "Widgets/Input/SEditableText.h"
#include "Widgets/Input/SMenuAnchor.h"
#include "Widgets/Layout/SScrollBox.h"
#include "Widgets/SWindow.h"
#include "Widgets/Text/SMultiLineEditableText.h"
#include "Widgets/Text/SRichTextBlock.h"
#include "Widgets/Text/STextBlock.h"
#include "Widgets/Views/SExpanderArrow.h"
#include "Widgets/Views/SListView.h"
#include "Widgets/Views/STableRow.h"
#include "Widgets/Views/STableViewBase.h"

/**
 * 具名而不是匿名命名空间：unity 编译会把几个 .cpp 拼到一起，匿名的会撞名字。
 */
DEFINE_LOG_CATEGORY_STATIC(LogUALUi, Log, All);

namespace UALUi
{
	// ────────────────────────────────────────────────────────────────────────
	// 控件分类
	// ────────────────────────────────────────────────────────────────────────

	enum class EKind : uint8
	{
		Other,
		Text,
		PropertyRow,
		CategoryRow,
		/** 分类底部的「高级」：不是树的展开，点它才把高级属性接在后面 */
		AdvancedRow,
		DockTab,
		DockStack,
		GraphPanel,
		ListPanel,
		ScrollBox,
		CheckBox,
		Menu,
		Combo,
		Button,
		Input,
		Column,
		Viewport,
		/** 「放置Actor」面板里的一格 */
		PlaceItem
	};

	/**
	 * 编辑器编译不带 RTTI，只能按类型名认。类型名是 SNew 时写死的字符串，
	 * 5.0 到 5.9 这批没改过名。每个名字只判一次，之后查表。
	 */
	EKind Classify(const SWidget& Widget)
	{
		static TMap<FName, EKind> Cache;
		const FName Type = Widget.GetType();
		if (const EKind* Known = Cache.Find(Type))
		{
			return *Known;
		}

		const FString S = Type.ToString();
		EKind Kind = EKind::Other;
		if (S == TEXT("STextBlock") || S == TEXT("SRichTextBlock"))
		{
			Kind = EKind::Text;
		}
		else if (S == TEXT("SDetailSingleItemRow"))
		{
			Kind = EKind::PropertyRow;
		}
		else if (S == TEXT("SDetailCategoryTableRow"))
		{
			Kind = EKind::CategoryRow;
		}
		else if (S == TEXT("SAdvancedDropdownRow"))
		{
			Kind = EKind::AdvancedRow;
		}
		else if (S == TEXT("SDockTab"))
		{
			Kind = EKind::DockTab;
		}
		else if (S == TEXT("SDockingTabStack"))
		{
			Kind = EKind::DockStack;
		}
		else if (S == TEXT("SGraphPanel"))
		{
			Kind = EKind::GraphPanel;
		}
		else if (S == TEXT("SListPanel"))
		{
			Kind = EKind::ListPanel;
		}
		else if (S == TEXT("SScrollBox"))
		{
			Kind = EKind::ScrollBox;
		}
		else if (S == TEXT("SCheckBox"))
		{
			Kind = EKind::CheckBox;
		}
		else if (S == TEXT("SPlacementAssetEntry"))
		{
			Kind = EKind::PlaceItem;
		}
		else if (S == TEXT("SMenuEntryBlock") || S == TEXT("SPlacementAssetMenuEntry"))
		{
			Kind = EKind::Menu;
		}
		else if (S == TEXT("SViewport"))
		{
			Kind = EKind::Viewport;
		}
		else if (S == TEXT("STableColumnHeader"))
		{
			Kind = EKind::Column;
		}
		else if (S == TEXT("SEditableText") || S == TEXT("SMultiLineEditableText") || S.EndsWith(TEXT("EditableTextBox"))
			|| S.EndsWith(TEXT("SearchBox")) || S.StartsWith(TEXT("SSpinBox")) || S.StartsWith(TEXT("SNumericEntryBox")))
		{
			Kind = EKind::Input;
		}
		else if (S.Contains(TEXT("ComboButton")) || S.Contains(TEXT("ComboBox")))
		{
			Kind = EKind::Combo;
		}
		else if (S.EndsWith(TEXT("Button")) || S == TEXT("SHyperlink") || S == TEXT("SToolBarButtonBlock")
			|| S == TEXT("SToolBarStackButtonBlock") || S == TEXT("SUniformToolbarButtonBlock"))
		{
			Kind = EKind::Button;
		}
		Cache.Add(Type, Kind);
		return Kind;
	}

	bool IsType(const SWidget& Widget, const TCHAR* Name)
	{
		return Widget.GetType() == FName(Name);
	}

	/** 带缓存的容器对外说自己没有子控件，得另问一句。5.8 起「放置Actor」面板就套着它 */
	FChildren* ChildrenOf(SWidget& Widget)
	{
		return IsType(Widget, TEXT("SInvalidationPanel")) ? Widget.GetAllChildren() : Widget.GetChildren();
	}

	/** 深度优先找第一个满足条件的后代（不含自己） */
	TSharedPtr<SWidget> FindDescendant(SWidget& Root, TFunctionRef<bool(SWidget&)> Accept, int32 Depth)
	{
		FChildren* Children = Depth > 0 ? ChildrenOf(Root) : nullptr;
		for (int32 i = 0; Children && i < Children->Num(); ++i)
		{
			const TSharedRef<SWidget> Child = Children->GetChildAt(i);
			if (Accept(*Child))
			{
				return Child;
			}
			if (TSharedPtr<SWidget> Found = FindDescendant(*Child, Accept, Depth - 1))
			{
				return Found;
			}
		}
		return nullptr;
	}

	// ────────────────────────────────────────────────────────────────────────
	// 文字
	// ────────────────────────────────────────────────────────────────────────

	/** 去掉图标字体的字符（私有区）和首尾空白，只留第一行 */
	FString CleanText(const FString& Raw)
	{
		FString Out;
		Out.Reserve(Raw.Len());
		for (const TCHAR Ch : Raw)
		{
			if (Ch == TEXT('\n') || Ch == TEXT('\r'))
			{
				if (!Out.TrimStartAndEnd().IsEmpty())
				{
					break;
				}
				continue;
			}
			if (Ch < 0xE000 || Ch > 0xF8FF)
			{
				Out.AppendChar(Ch);
			}
		}
		return Out.TrimStartAndEnd();
	}

	/** 比较用：不分大小写，不管空格和句尾的冒号、省略号 */
	FString Normalize(const FString& Raw)
	{
		FString Out;
		Out.Reserve(Raw.Len());
		for (const TCHAR Ch : Raw)
		{
			if (!FChar::IsWhitespace(Ch))
			{
				Out.AppendChar(FChar::ToLower(Ch));
			}
		}
		while (Out.Len() > 0)
		{
			const TCHAR Last = Out[Out.Len() - 1];
			if (Last != TEXT(':') && Last != 0xFF1A && Last != TEXT('.') && Last != 0x2026 && Last != TEXT('*'))
			{
				break;
			}
			Out.LeftChopInline(1);
		}
		return Out;
	}

	FString TextOf(SWidget& Widget)
	{
		if (IsType(Widget, TEXT("SRichTextBlock")))
		{
			// 富文本里夹着样式标记，例如「函数<TinyText.Subdued>（18可覆盖）</>」
			const FString Raw = static_cast<SRichTextBlock&>(Widget).GetText().ToString();
			FString Plain;
			bool bInTag = false;
			for (const TCHAR Ch : Raw)
			{
				if (Ch == TEXT('<') || Ch == TEXT('>'))
				{
					bInTag = Ch == TEXT('<');
				}
				else if (!bInTag)
				{
					Plain.AppendChar(Ch);
				}
			}
			return CleanText(Plain);
		}
		return CleanText(static_cast<STextBlock&>(Widget).GetText().ToString());
	}

	enum class ETexts : uint8
	{
		/** 看得见的 */
		Visible,
		/** 看得见、且不在按钮里的：属性行的名字用这个，免得把行里按钮的字当成属性名 */
		VisibleOutsideButtons,
		/** 藏起来的也要：图标按钮的标签多半是隐藏的 */
		All
	};

	void CollectTexts(SWidget& Root, ETexts Mode, TArray<FString>& Out, int32 Depth = 24)
	{
		if (Depth <= 0 || Out.Num() >= 16 || (Mode != ETexts::All && !Root.GetVisibility().IsVisible()))
		{
			return;
		}
		const EKind Kind = Classify(Root);
		if (Kind == EKind::Text)
		{
			const FString Text = TextOf(Root);
			if (!Text.IsEmpty())
			{
				Out.AddUnique(Text);
			}
			return;
		}
		if (Mode == ETexts::VisibleOutsideButtons
			&& (Kind == EKind::Button || Kind == EKind::Combo || Kind == EKind::CheckBox || Kind == EKind::Input))
		{
			return;
		}
		FChildren* Children = ChildrenOf(Root);
		for (int32 i = 0; Children && i < Children->Num(); ++i)
		{
			CollectTexts(*Children->GetChildAt(i), Mode, Out, Depth - 1);
		}
	}

	FString FirstText(SWidget& Root, ETexts Mode)
	{
		TArray<FString> Texts;
		CollectTexts(Root, Mode, Texts);
		return Texts.Num() > 0 ? Texts[0] : FString();
	}

	/** 提示文字的第一行，去掉结尾的快捷键「(Ctrl+S)」 */
	FString TooltipOf(SWidget& Widget)
	{
		const TSharedPtr<IToolTip> ToolTip = Widget.GetToolTip();
		if (!ToolTip.IsValid() || ToolTip->IsEmpty())
		{
			return FString();
		}
		FString Text = FirstText(*ToolTip->GetContentWidget(), ETexts::All);
		int32 Open = INDEX_NONE;
		if (Text.EndsWith(TEXT(")")) && Text.FindLastChar(TEXT('('), Open) && Open > 0)
		{
			const FString Inside = Text.Mid(Open + 1);
			if (Inside.Contains(TEXT("+")) || Inside.Len() <= 4)
			{
				Text = Text.Left(Open).TrimEnd();
			}
		}
		return Text;
	}

	/** 自己没有提示就往里找一层：工具栏的提示挂在块里面的按钮上 */
	FString TooltipNear(SWidget& Widget)
	{
		FString Text = TooltipOf(Widget);
		if (Text.IsEmpty())
		{
			FindDescendant(Widget, [&Text](SWidget& Child)
			{
				Text = TooltipOf(Child);
				return !Text.IsEmpty();
			}, 4);
		}
		return Text;
	}

	// ────────────────────────────────────────────────────────────────────────
	// 列表和行
	// ────────────────────────────────────────────────────────────────────────

	/** SExpanderArrow 把所属的行存在 protected 成员里，派生一层就能合法地读到 */
	struct FExpanderPeek : public SExpanderArrow
	{
		static TSharedPtr<ITableRow> RowOf(SExpanderArrow& Arrow)
		{
			return (Arrow.*(&FExpanderPeek::OwnerRowPtr)).Pin();
		}
	};

	/**
	 * 行控件对应的 ITableRow。
	 *
	 * 细节面板的行和引擎现成的 STableRow<...> 都从 STableRow 派生，元素类型不影响基类布局，
	 * 可以直接转；别的行只在里面有展开箭头时才认，认不出就回空，不猜。
	 */
	ITableRow* RowOf(SWidget& Widget)
	{
		const EKind Kind = Classify(Widget);
		if (Kind == EKind::PropertyRow || Kind == EKind::CategoryRow || Kind == EKind::AdvancedRow
			|| IsType(Widget, TEXT("SDetailMultiTopLevelObjectTableRow")) || Widget.GetTypeAsString().StartsWith(TEXT("STableRow")))
		{
			return static_cast<ITableRow*>(static_cast<STableRow<TSharedPtr<int32>>*>(&Widget));
		}
		const TSharedPtr<SWidget> Arrow = FindDescendant(Widget, [](SWidget& Child)
		{
			return IsType(Child, TEXT("SExpanderArrow"));
		}, 10);
		if (Arrow.IsValid())
		{
			const TSharedPtr<ITableRow> Row = FExpanderPeek::RowOf(static_cast<SExpanderArrow&>(*Arrow));
			if (Row.IsValid() && &Row->AsWidget().Get() == &Widget)
			{
				return Row.Get();
			}
		}
		return nullptr;
	}

	/** 触发点击的那个函数是 protected 的，同样派生一层来用。只用在「高级」的展开按钮上 */
	struct FButtonPeek : public SButton
	{
		static void Click(SButton& Button)
		{
			(Button.*(&FButtonPeek::ExecuteOnClick))();
		}
	};

	/** 「高级」那一行的展开按钮。已经展开、按钮禁用时回空 */
	TSharedPtr<SButton> CollapsedAdvanced(SWidget& Row)
	{
		if (Classify(Row) != EKind::AdvancedRow)
		{
			return nullptr;
		}
		const TSharedPtr<SWidget> Button = FindDescendant(Row, [](SWidget& Child) { return IsType(Child, TEXT("SButton")); }, 12);
		// 展开没展开只写在提示文字里
		const FString Show = NSLOCTEXT("DetailsView", "ShowAdvanced", "Show Advanced").ToString();
		return Button.IsValid() && Button->IsEnabled() && Button->GetVisibility().IsVisible() && TooltipOf(*Button) == CleanText(Show)
			? StaticCastSharedPtr<SButton>(Button)
			: nullptr;
	}

	/** SListPanel 只有 STableViewBase 会建。往上越过它自己搭的那几层布局，第一个别的控件就是列表 */
	TSharedPtr<STableViewBase> TableOf(const SWidget& ListPanel)
	{
		static const TSet<FName> Layout = {
			TEXT("SOverlay"), TEXT("SBox"), TEXT("SHorizontalBox"), TEXT("SVerticalBox"), TEXT("SBorder"),
			TEXT("SScrollBorder"), TEXT("SListPanel"), TEXT("SImage")
		};
		TSharedPtr<SWidget> Parent = ListPanel.GetParentWidget();
		for (int32 i = 0; i < 10 && Parent.IsValid(); ++i, Parent = Parent->GetParentWidget())
		{
			if (!Layout.Contains(Parent->GetType()))
			{
				return StaticCastSharedPtr<STableViewBase>(Parent);
			}
		}
		return nullptr;
	}

	/** 列表里的两个行容器：固定在顶上的父级行，和正文行 */
	void PanelsOf(STableViewBase& Table, TSharedPtr<SWidget>& OutPinned, TSharedPtr<SWidget>& OutItems)
	{
		TArray<TSharedPtr<SWidget>> Panels;
		FindDescendant(Table, [&Panels](SWidget& Child)
		{
			if (IsType(Child, TEXT("SListPanel")))
			{
				Panels.Add(Child.AsShared());
			}
			return Panels.Num() >= 2;
		}, 8);
		// 引擎一直先摆固定行、再摆正文行；只有一个的就是正文（5.0，或者列表用的是外面给的滚动条）。
		// 不能按行数认：屏幕上剩三行正文、顶上又正好固定三行时会认反
		OutItems = Panels.Num() > 0 ? Panels.Last() : nullptr;
		OutPinned = Panels.Num() > 1 ? Panels[0] : nullptr;
	}

	/** 属性行里名字一栏、值一栏之间的分隔条。整行都是自定义内容的行没有 */
	TSharedPtr<SWidget> SplitterOf(SWidget& Row)
	{
		return FindDescendant(Row, [](SWidget& Child)
		{
			return Child.GetTypeAsString().Contains(TEXT("Splitter")) && Child.GetChildren()->Num() >= 2;
		}, 12);
	}

	FString RowName(SWidget& Row)
	{
		if (Classify(Row) != EKind::PropertyRow)
		{
			return FirstText(Row, ETexts::Visible);
		}
		const FString Plain = FirstText(Row, ETexts::VisibleOutsideButtons);
		// 「位置」「旋转」这几行的名字本身就是个下拉按钮，字在按钮里
		const TSharedPtr<SWidget> Splitter = SplitterOf(Row);
		if (!Splitter.IsValid())
		{
			return Plain;
		}
		SWidget& NameColumn = *Splitter->GetChildren()->GetChildAt(0);
		const FString Named = FirstText(NameColumn, ETexts::VisibleOutsideButtons);
		return Named.IsEmpty() ? FirstText(NameColumn, ETexts::Visible) : Named;
	}

	struct FSeenRow
	{
		int32 Indent = 0;
		FString Name;
	};

	struct FSeenList
	{
		TWeakPtr<STableViewBase> Table;
		/** 全部展开时从上到下的每一行 */
		TArray<FSeenRow> Rows;
	};

	/** 翻过的列表长什么样。父级滚出画面后就没有控件了，靠这个补回路径 */
	TMap<const STableViewBase*, FSeenList>& SeenLists()
	{
		static TMap<const STableViewBase*, FSeenList> Map;
		return Map;
	}

	/** 眼前这几行在翻过的列表里只对得上一处时，给出它们上面的各级父级 */
	bool RecallAncestors(const STableViewBase& Table, const TArray<FSeenRow>& Visible, TArray<FString>& Out)
	{
		const FSeenList* const List = SeenLists().Find(&Table);
		if (!List || !List->Table.IsValid() || Visible.Num() == 0)
		{
			return false;
		}
		const TArray<FSeenRow>& Rows = List->Rows;
		const auto Same = [](const FSeenRow& A, const FSeenRow& B) { return A.Indent == B.Indent && A.Name == B.Name; };
		int32 Match = INDEX_NONE;
		for (int32 Start = 0; Start < Rows.Num(); ++Start)
		{
			int32 At = Start;
			bool bAll = Same(Rows[Start], Visible[0]);
			for (int32 i = 1; bAll && i < Visible.Num(); ++i)
			{
				// 折叠着的子级可以跳过，同级和上级不能跳
				for (++At; At < Rows.Num() && !Same(Rows[At], Visible[i]) && Rows[At].Indent > Visible[i].Indent; ++At)
				{
				}
				bAll = At < Rows.Num() && Same(Rows[At], Visible[i]);
			}
			if (bAll)
			{
				if (Match != INDEX_NONE)
				{
					return false;
				}
				Match = Start;
			}
		}
		if (Match == INDEX_NONE)
		{
			return false;
		}
		Out.SetNum(Rows[Match].Indent);
		int32 Need = Rows[Match].Indent;
		for (int32 i = Match - 1; i >= 0 && Need > 0; --i)
		{
			if (Rows[i].Indent < Need)
			{
				Need = Rows[i].Indent;
				Out[Need] = Rows[i].Name;
			}
		}
		return true;
	}

	/** 没翻过的细节面板：按属性自己声明的分类说它在哪组。同名属性有好几个时不猜 */
	bool GuessCategory(const STableViewBase& Table, const FString& Name, FString& Out)
	{
		TSharedPtr<SWidget> Parent = Table.GetParentWidget();
		while (Parent.IsValid() && !IsType(*Parent, TEXT("SDetailsView")))
		{
			Parent = Parent->GetParentWidget();
		}
		if (!Parent.IsValid())
		{
			return false;
		}
		Out.Reset();
		for (const FPropertyPath& Path : static_cast<IDetailsView&>(*Parent).GetPropertiesInOrderDisplayed())
		{
			const FProperty* const Property = Path.GetLeafMostProperty().Property.Get();
			if (!Property || CleanText(Property->GetDisplayNameText().ToString()) != Name)
			{
				continue;
			}
			const FString Category = FObjectEditorUtils::GetCategoryText(Property).ToString();
			if (!Out.IsEmpty() && Out != Category)
			{
				return false;
			}
			Out = Category;
		}
		return !Out.IsEmpty();
	}

	// ────────────────────────────────────────────────────────────────────────
	// 遍历
	// ────────────────────────────────────────────────────────────────────────

	/** 从外到内的一段路径。只活在递归的栈上，存进结果时才拼成字符串 */
	struct FCrumb
	{
		const FCrumb* Parent = nullptr;
		FString Text;
	};

	FString JoinCrumbs(const FCrumb* Last, const FString& Name = FString())
	{
		TArray<FString> Parts;
		if (!Name.IsEmpty())
		{
			Parts.Add(Name);
		}
		for (const FCrumb* It = Last; It; It = It->Parent)
		{
			if (!It->Text.IsEmpty())
			{
				Parts.Insert(It->Text, 0);
			}
		}
		return FString::Join(Parts, TEXT(" > "));
	}

	using FTabChain = TArray<TWeakPtr<SDockTab>>;

	struct FHit
	{
		TSharedPtr<SWidget> Widget;
		TSharedPtr<SWindow> Window;
		FString Role;
		FString Name;
		/** 别的叫法：提示文字、藏起来的标签、节点的短标题 */
		TArray<FString> Aliases;
		FString Path;
		/** 窗口标题和所有外层标签页，只用来判 within */
		FString Scope;
		FSlateRect Full;
		FSlateRect Clipped;
		double Exposure = 0.0;
		bool bVisible = false;
		bool bInProperty = false;
		TWeakPtr<STableViewBase> Table;
		int32 ItemIndex = INDEX_NONE;
		TWeakPtr<SScrollBox> ScrollBox;
		TWeakObjectPtr<UEdGraphNode> Node;
		UEdGraphPin* Pin = nullptr;
	};

	struct FTableRef
	{
		TWeakPtr<STableViewBase> Table;
		TSharedPtr<SWindow> Window;
		FString Path;
		FString Scope;
		FTabChain Chain;
		/** 见 FCtx::PlaceGroup */
		FString PlaceGroup;
		bool bDetails = false;
	};

	struct FGraphRef
	{
		TWeakPtr<SGraphPanel> Panel;
		FString Path;
		FString Scope;
		FTabChain Chain;
	};

	struct FBackgroundTab
	{
		TSharedPtr<SDockTab> Tab;
		TSharedPtr<SWindow> Window;
		FString Scope;
		FTabChain Chain;
	};

	FSlateRect Intersect(const FSlateRect& A, const FSlateRect& B)
	{
		FSlateRect Out(FMath::Max(A.Left, B.Left), FMath::Max(A.Top, B.Top), FMath::Min(A.Right, B.Right), FMath::Min(A.Bottom, B.Bottom));
		Out.Right = FMath::Max(Out.Left, Out.Right);
		Out.Bottom = FMath::Max(Out.Top, Out.Bottom);
		return Out;
	}

	double AreaOf(const FSlateRect& R)
	{
		return FMath::Max(0.0, double(R.Right) - R.Left) * FMath::Max(0.0, double(R.Bottom) - R.Top);
	}

	/** 露出来几成。本来就比容器大的，占满大半个容器也算全露 */
	double ExposureOf(const FSlateRect& Full, const FSlateRect& Shown, const FSlateRect& Clip)
	{
		const double Seen = AreaOf(Shown);
		if (Seen < 9.0)
		{
			return 0.0;
		}
		return Seen >= AreaOf(Clip) * 0.4 ? 1.0 : Seen / FMath::Max(1.0, AreaOf(Full));
	}

	bool Clips(const SWidget& Widget, EKind Kind)
	{
		return Kind == EKind::ListPanel || Kind == EKind::GraphPanel || Kind == EKind::ScrollBox || Kind == EKind::Viewport
			|| Widget.GetClipping() != EWidgetClipping::Inherit;
	}

	const TCHAR* RoleOf(EKind Kind)
	{
		switch (Kind)
		{
		case EKind::Text: return TEXT("text");
		case EKind::PropertyRow: return TEXT("property");
		case EKind::CategoryRow:
		case EKind::AdvancedRow: return TEXT("category");
		case EKind::DockTab: return TEXT("tab");
		case EKind::CheckBox: return TEXT("checkbox");
		case EKind::Menu: return TEXT("menu");
		case EKind::Combo: return TEXT("combo");
		case EKind::Button: return TEXT("button");
		case EKind::Input: return TEXT("input");
		case EKind::Column: return TEXT("column");
		case EKind::Viewport: return TEXT("viewport");
		default: return TEXT("row");
		}
	}

	FString NodeName(const UEdGraphNode& Node)
	{
		FString Name = CleanText(Node.GetNodeTitle(ENodeTitleType::FullTitle).ToString());
		return Name.IsEmpty() ? CleanText(Node.GetNodeTitle(ENodeTitleType::ListView).ToString()) : Name;
	}

	/** 引脚显示的名字；执行引脚界面上不写字，退回内部名（execute / then） */
	FString PinName(const UEdGraphPin& Pin)
	{
		const UEdGraphSchema* Schema = Pin.GetOwningNodeUnchecked() ? Pin.GetSchema() : nullptr;
		const FString Shown = Schema ? CleanText(Schema->GetPinDisplayName(&Pin).ToString()) : FString();
		return Shown.IsEmpty() ? Pin.PinName.ToString() : Shown;
	}

	/** 按钮、勾选框、菜单、输入框叫什么。行、标签页、节点、引脚各有自己的取法 */
	FString ControlName(SWidget& Widget, EKind Kind, TArray<FString>* OutAliases = nullptr)
	{
		FString Name;
		if (Kind == EKind::Input)
		{
			TSharedPtr<SWidget> Edit = IsType(Widget, TEXT("SEditableText"))
				? TSharedPtr<SWidget>(Widget.AsShared())
				: FindDescendant(Widget, [](SWidget& Child) { return IsType(Child, TEXT("SEditableText")); }, 10);
			if (Edit.IsValid())
			{
				Name = CleanText(static_cast<SEditableText&>(*Edit).GetHintText().ToString());
			}
			return Name;
		}
		Name = FirstText(Widget, ETexts::Visible);
		const FString Tip = TooltipNear(Widget);
		if (OutAliases)
		{
			CollectTexts(Widget, ETexts::All, *OutAliases);
			if (!Tip.IsEmpty())
			{
				OutAliases->AddUnique(Tip);
			}
		}
		return Name.IsEmpty() ? Tip : Name;
	}

	/** 一个标签管理器注册过哪些标签页，也只有派生类读得到 */
	struct FManagerPeek : public FTabManager
	{
		static void TabIds(FTabManager& Manager, TArray<FName>& Out)
		{
			(Manager.*(&FManagerPeek::TabSpawner)).GetKeys(Out);
		}
	};

	/** 下拉框、菜单栏、子菜单都是 SMenuAnchor，弹出来的那个窗口只有派生类读得到 */
	struct FAnchorPeek : public SMenuAnchor
	{
		static TSharedPtr<SWindow> Popup(SWidget& Widget)
		{
			const FString Type = Widget.GetTypeAsString();
			if (Type != TEXT("SMenuAnchor") && Type != TEXT("SComboButton") && !Type.StartsWith(TEXT("SComboBox<")))
			{
				return nullptr;
			}
			const TSharedPtr<IMenu> Menu = (static_cast<SMenuAnchor&>(Widget).*(&FAnchorPeek::PopupMenuPtr)).Pin();
			return Menu.IsValid() ? Menu->GetOwnedWindow() : nullptr;
		}
	};

	/** 右键菜单不挂在哪个控件上，由 ui.press 记下是在哪儿点出来的 */
	TArray<TPair<TWeakPtr<SWindow>, FString>>& ContextMenus()
	{
		static TArray<TPair<TWeakPtr<SWindow>, FString>> List;
		List.RemoveAll([](const TPair<TWeakPtr<SWindow>, FString>& Item) { return !Item.Key.IsValid(); });
		return List;
	}

	class FWalker
	{
	public:
		TArray<FHit> Hits;
		TArray<FTableRef> Tables;
		TArray<FGraphRef> Graphs;
		TArray<FBackgroundTab> Background;
		/** 收在侧边栏里、这会儿没拉开的 */
		TArray<FBackgroundTab> Drawers;
		/** 收在侧边栏里、正拉开着的 */
		TArray<FBackgroundTab> OpenDrawers;

		/** 走一遍所有能点到的编辑器窗口，包括弹出的菜单 */
		void WalkAll(int64 OnlyWindow = 0)
		{
			for (const TSharedRef<SWindow>& Window : FSlateApplication::Get().GetInteractiveTopLevelWindows())
			{
				WalkWindow(Window, OnlyWindow);
			}
			CollectSidebar();
		}

		/** 走一个没显示出来的标签页。位置是假的，只用来认里面有什么 */
		void WalkBackground(const FBackgroundTab& From)
		{
			bDetached = true;
			CurrentWindow = From.Window;
			CurrentChain = From.Chain;
			FCtx Ctx;
			Ctx.Scope = From.Scope;
			const TSharedRef<SWidget> Content = From.Tab->GetContent();
			TabContents.Add(&Content.Get(), CleanText(From.Tab->GetTabLabel().ToString()));
			const FGeometry Fake = FakeGeometry();
			Walk(Content, Fake, Fake.GetLayoutBoundingRect(), Ctx, 0);
			CollectSidebar();
		}

		/** 只看一行。翻列表时用，行还没摆好位置，只认名字 */
		void WalkRow(const FTableRef& Ref, SWidget& Row, int32 Index, const TArray<FString>& Ancestors)
		{
			bDetached = true;
			CurrentWindow = Ref.Window;
			CurrentChain = Ref.Chain;
			TArray<FCrumb> Crumbs;
			Crumbs.Reserve(Ancestors.Num() + 1);
			Crumbs.Add(FCrumb{ nullptr, Ref.Path });
			for (const FString& Ancestor : Ancestors)
			{
				Crumbs.Add(FCrumb{ &Crumbs.Last(), Ancestor });
			}
			FCtx Ctx;
			Ctx.Scope = Ref.Scope;
			Ctx.Crumb = &Crumbs.Last();
			Ctx.Table = Ref.Table;
			Ctx.ItemIndex = Index;
			Ctx.PlaceGroup = Ref.PlaceGroup;
			const FGeometry Fake = FakeGeometry();
			VisitRow(Row.AsShared(), Fake, Fake.GetLayoutBoundingRect(), Ctx, 0);
		}

		static FGeometry FakeGeometry()
		{
			return FGeometry::MakeRoot(FVector2D(1000.0, 900.0), FSlateLayoutTransform());
		}

	private:
		struct FCtx
		{
			const FCrumb* Crumb = nullptr;
			FString Scope;
			/** 外层已经报过的名字：工具栏块里面的按钮和它同名，只报外层 */
			FString EntityName;
			TWeakPtr<STableViewBase> Table;
			int32 ItemIndex = INDEX_NONE;
			TWeakPtr<SScrollBox> ScrollBox;
			TWeakObjectPtr<UEdGraphNode> Node;
			const TSet<TSharedRef<SWidget>>* Pins = nullptr;
			bool bInProperty = false;
			bool bMuteText = false;
			/** 「放置Actor」面板这会儿翻到哪一类 */
			FString PlaceGroup;
			/** 位置、旋转这种一行几个数的，数到第几个了 */
			int32* Axis = nullptr;
		};

		void VisitStack(SWidget& Stack, const FCtx& Ctx);
		void AddBackground(TArray<FBackgroundTab>& To, const TSharedRef<SDockTab>& Tab, const FCtx& Ctx);

		/** 收进侧边栏、这会儿又没拉开的标签页，和后台标签页一样待查 */
		void CollectSidebar()
		{
			for (const FBackgroundTab& Item : Sidebar)
			{
				if (Shown.Contains(&Item.Tab->GetContent().Get()))
				{
					OpenDrawers.Add(Item);
				}
				else
				{
					Background.Add(Item);
					Drawers.Add(Item);
				}
			}
			Sidebar.Reset();
		}
		void WalkWindow(const TSharedRef<SWindow>& Window, int64 OnlyWindow);
		void Walk(const TSharedRef<SWidget>& Widget, const FGeometry& Geometry, FSlateRect Clip, FCtx Ctx, int32 Depth);
		void WalkChildren(const TSharedRef<SWidget>& Widget, const FGeometry& Geometry, const FSlateRect& Clip, const FCtx& Ctx, int32 Depth);
		void VisitRow(const TSharedRef<SWidget>& Row, const FGeometry& Geometry, const FSlateRect& Clip, FCtx Ctx, int32 Depth);
		void VisitList(const TSharedRef<SWidget>& Panel, const FGeometry& Geometry, const FSlateRect& Clip, FCtx Ctx, int32 Depth);
		void VisitGraph(const TSharedRef<SWidget>& Panel, const FGeometry& Geometry, const FSlateRect& Clip, FCtx Ctx, int32 Depth);
		FHit& AddHit(const TSharedRef<SWidget>& Widget, const TCHAR* Role, const FString& Name, const FSlateRect& Full, const FSlateRect& Clip, const FCtx& Ctx);

		TSharedPtr<SWindow> CurrentWindow;
		FTabChain CurrentChain;
		/** 弹出来的菜单是从哪儿打开的。菜单是独立的窗口，不接上的话里面的项没有出处 */
		TMap<const SWindow*, FString> Popups;
		/** 标签页的内容不挂在标签页下面，得记着哪块内容属于哪个标签 */
		TMap<const SWidget*, FString> TabContents;
		TSet<const SWidget*> Shown;
		TArray<FBackgroundTab> Sidebar;
		bool bDetached = false;
	};

	int64 NativeId(const TSharedPtr<SWindow>& Window)
	{
		const TSharedPtr<FGenericWindow> Native = Window.IsValid() ? Window->GetNativeWindow() : nullptr;
		return Native.IsValid() ? int64(reinterpret_cast<UPTRINT>(Native->GetOSWindowHandle())) : 0;
	}

	void FWalker::WalkWindow(const TSharedRef<SWindow>& Window, int64 OnlyWindow)
	{
		const EWindowType Type = Window->GetType();
		if (!Window->IsVisible() || Window->IsWindowMinimized() || Type == EWindowType::ToolTip || Type == EWindowType::CursorDecorator)
		{
			return;
		}
		if (OnlyWindow == 0 || OnlyWindow == NativeId(Window))
		{
			CurrentWindow = Window;
			const FGeometry Geometry = Window->GetWindowGeometryInScreen();
			FCtx Ctx;
			Ctx.Scope = CleanText(Window->GetTitle().ToString());
			FCrumb Opener;
			if (const FString* const From = Popups.Find(&Window.Get()))
			{
				Opener.Text = *From;
			}
			else if (const TPair<TWeakPtr<SWindow>, FString>* const Menu = ContextMenus().FindByPredicate([&Window](const TPair<TWeakPtr<SWindow>, FString>& Item) { return Item.Key == Window; }))
			{
				Opener.Text = Menu->Value;
			}
			Ctx.Crumb = Opener.Text.IsEmpty() ? nullptr : &Opener;
			Walk(Window, Geometry, Geometry.GetLayoutBoundingRect(), Ctx, 0);
			// 菜单是它的子窗口，指定了主窗口时也要算进来
			OnlyWindow = 0;
		}
		for (const TSharedRef<SWindow>& Child : Window->GetChildWindows())
		{
			WalkWindow(Child, OnlyWindow);
		}
	}

	FHit& FWalker::AddHit(const TSharedRef<SWidget>& Widget, const TCHAR* Role, const FString& Name, const FSlateRect& Full, const FSlateRect& Clip, const FCtx& Ctx)
	{
		FHit& Hit = Hits.AddDefaulted_GetRef();
		Hit.Widget = Widget;
		Hit.Window = CurrentWindow;
		Hit.Role = Role;
		Hit.Name = Name;
		Hit.Path = JoinCrumbs(Ctx.Crumb, Name);
		Hit.Scope = Ctx.Scope;
		Hit.Full = Full;
		Hit.Clipped = Intersect(Full, Clip);
		Hit.Exposure = bDetached ? 0.0 : ExposureOf(Full, Hit.Clipped, Clip);
		Hit.bVisible = Hit.Exposure >= 0.6;
		Hit.bInProperty = Ctx.bInProperty;
		Hit.Table = Ctx.Table;
		Hit.ItemIndex = Ctx.ItemIndex;
		Hit.ScrollBox = Ctx.ScrollBox;
		Hit.Node = Ctx.Node;
		return Hit;
	}

	void FWalker::WalkChildren(const TSharedRef<SWidget>& Widget, const FGeometry& Geometry, const FSlateRect& Clip, const FCtx& Ctx, int32 Depth)
	{
		FArrangedChildren Arranged(EVisibility::Visible);
		Widget->ArrangeChildren(Geometry, Arranged);
		for (int32 i = 0; i < Arranged.Num(); ++i)
		{
			Walk(Arranged[i].Widget, Arranged[i].Geometry, Clip, Ctx, Depth + 1);
		}
	}

	/** 有几个输入框，输入框里面套的不重复算 */
	int32 CountInputs(SWidget& Root, int32 Depth = 24)
	{
		if (Depth <= 0 || !Root.GetVisibility().IsVisible())
		{
			return 0;
		}
		if (Classify(Root) == EKind::Input)
		{
			return 1;
		}
		int32 Count = 0;
		FChildren* const Children = ChildrenOf(Root);
		for (int32 i = 0; Children && i < Children->Num(); ++i)
		{
			Count += CountInputs(*Children->GetChildAt(i), Depth - 1);
		}
		return Count;
	}

	void FWalker::VisitRow(const TSharedRef<SWidget>& Row, const FGeometry& Geometry, const FSlateRect& Clip, FCtx Ctx, int32 Depth)
	{
		const EKind Kind = Classify(*Row);
		// 旧版本的「放置Actor」面板是个列表，一行里面套一格，只报那一格
		if (Kind == EKind::Other && FindDescendant(*Row, [](SWidget& Child) { return Classify(Child) == EKind::PlaceItem; }, 4))
		{
			WalkChildren(Row, Geometry, Clip, Ctx, Depth);
			return;
		}
		const FString Name = RowName(*Row);
		if (!Name.IsEmpty())
		{
			const bool bDetail = Kind == EKind::PropertyRow || Kind == EKind::CategoryRow || Kind == EKind::AdvancedRow;
			AddHit(Row, RoleOf(bDetail ? Kind : EKind::Other), Name, Geometry.GetRenderBoundingRect(), Clip, Ctx);
		}
		const FCrumb Self{ Ctx.Crumb, Name };
		Ctx.Crumb = &Self;
		Ctx.EntityName = Name;
		Ctx.bInProperty = Kind == EKind::PropertyRow && !Name.IsEmpty();
		int32 Axis = 0;
		const TSharedPtr<SWidget> Splitter = Ctx.bInProperty ? SplitterOf(*Row) : nullptr;
		if (Splitter.IsValid())
		{
			const int32 Count = CountInputs(*Splitter->GetChildren()->GetChildAt(1));
			Ctx.Axis = Count >= 2 && Count <= 4 ? &Axis : nullptr;
		}
		// 有名字的行整行算一个东西，里面的字不再单独报
		Ctx.bMuteText = !Name.IsEmpty();
		WalkChildren(Row, Geometry, Clip, Ctx, Depth);
	}

	void FWalker::VisitList(const TSharedRef<SWidget>& Panel, const FGeometry& Geometry, const FSlateRect& Clip, FCtx Ctx, int32 Depth)
	{
		const TSharedPtr<STableViewBase> Table = TableOf(*Panel);
		TSharedPtr<SWidget> Pinned;
		TSharedPtr<SWidget> Items;
		if (Table.IsValid())
		{
			PanelsOf(*Table, Pinned, Items);
			if (Items == Panel)
			{
				FTableRef& Ref = Tables.AddDefaulted_GetRef();
				Ref.Table = Table;
				Ref.Window = CurrentWindow;
				Ref.Path = JoinCrumbs(Ctx.Crumb);
				Ref.Scope = Ctx.Scope;
				Ref.Chain = CurrentChain;
				Ref.PlaceGroup = Ctx.PlaceGroup;
				Ref.bDetails = Table->GetTypeAsString().Contains(TEXT("DetailTree"));
			}
		}

		// 每一层最近的那个父级。列表只有看得见的行才有控件，滚走的父级在固定行里
		// 存的是互相指着的指针，容量必须固定，扩容搬家就全断了
		TArray<FCrumb, TFixedAllocator<64>> Levels;
		const FCrumb* const Base = Ctx.Crumb;
		const auto Push = [&Levels, Base](int32 Indent, const FString& Name)
		{
			Indent = FMath::Clamp(Indent, 0, 60);
			Levels.SetNum(FMath::Min(Levels.Num(), Indent));
			while (Levels.Num() < Indent)
			{
				Levels.Add(FCrumb{ Levels.Num() ? &Levels.Last() : Base, FString() });
			}
			Levels.Add(FCrumb{ Levels.Num() ? &Levels.Last() : Base, Name });
		};
		if (Pinned.IsValid() && Items == Panel)
		{
			FChildren* PinnedRows = Pinned->GetChildren();
			for (int32 i = 0; i < PinnedRows->Num(); ++i)
			{
				// 固定行从外到内排，第几个就是第几层
				Push(i, RowName(*PinnedRows->GetChildAt(i)));
			}
		}

		FArrangedChildren Arranged(EVisibility::Visible);
		Panel->ArrangeChildren(Geometry, Arranged);
		if (Items == Panel && Arranged.Num() > 0)
		{
			TArray<FSeenRow> Visible;
			for (int32 i = 0; i < FMath::Min(Arranged.Num(), 8); ++i)
			{
				if (ITableRow* const Row = RowOf(*Arranged[i].Widget))
				{
					Visible.Add(FSeenRow{ Row->GetIndentLevel(), RowName(*Arranged[i].Widget) });
				}
			}
			TArray<FString> Lost;
			FString Category;
			if (Visible.Num() > 0 && Visible[0].Indent > Levels.Num())
			{
				if (!RecallAncestors(*Table, Visible, Lost) && GuessCategory(*Table, Visible[0].Name, Category))
				{
					Lost.Add(Category);
				}
			}
			for (int32 i = 0; i < Lost.Num(); ++i)
			{
				Push(i, Lost[i]);
			}
		}
		for (int32 i = 0; i < Arranged.Num(); ++i)
		{
			const TSharedRef<SWidget> RowWidget = Arranged[i].Widget;
			ITableRow* const Row = RowOf(*RowWidget);
			const int32 Indent = Row ? FMath::Clamp(Row->GetIndentLevel(), 0, 60) : 0;
			FCtx RowCtx = Ctx;
			RowCtx.Table = Table;
			RowCtx.ItemIndex = Row && Items == Panel ? Row->GetIndexInList() : INDEX_NONE;
			Push(Indent, RowName(*RowWidget));
			RowCtx.Crumb = Levels.Num() > 1 ? &Levels[Levels.Num() - 2] : Base;
			VisitRow(RowWidget, Arranged[i].Geometry, Clip, RowCtx, Depth + 1);
		}
	}

	void FWalker::VisitGraph(const TSharedRef<SWidget>& Panel, const FGeometry& Geometry, const FSlateRect& Clip, FCtx Ctx, int32 Depth)
	{
		FGraphRef& Ref = Graphs.AddDefaulted_GetRef();
		Ref.Panel = StaticCastSharedRef<SGraphPanel>(Panel);
		Ref.Path = JoinCrumbs(Ctx.Crumb);
		Ref.Scope = Ctx.Scope;
		Ref.Chain = CurrentChain;

		// 排版结果里除了节点还有叠在节点上的小图标（断点、行为树的序号、动画图的标记），
		// 那些不是 SNode，按节点去转会直接崩。只有面板自己的子控件才是节点
		TSet<const SWidget*> NodeWidgets;
		FChildren* const PanelNodes = Panel->GetChildren();
		for (int32 i = 0; PanelNodes && i < PanelNodes->Num(); ++i)
		{
			NodeWidgets.Add(&PanelNodes->GetChildAt(i).Get());
		}

		FArrangedChildren Arranged(EVisibility::Visible);
		Panel->ArrangeChildren(Geometry, Arranged);
		for (int32 i = 0; i < Arranged.Num(); ++i)
		{
			const TSharedRef<SWidget> Child = Arranged[i].Widget;
			if (!NodeWidgets.Contains(&Child.Get()))
			{
				continue;
			}
			UEdGraphNode* const Node = Cast<UEdGraphNode>(StaticCastSharedRef<SNodePanel::SNode>(Child)->GetObjectBeingDisplayed());
			if (!Node)
			{
				continue;
			}
			FCtx NodeCtx = Ctx;
			NodeCtx.Node = Node;
			const FString Name = NodeName(*Node);
			FHit& Hit = AddHit(Child, TEXT("node"), Name, Arranged[i].Geometry.GetRenderBoundingRect(), Clip, NodeCtx);
			Hit.Aliases.Add(CleanText(Node->GetNodeTitle(ENodeTitleType::ListView).ToString()));

			TSet<TSharedRef<SWidget>> Pins;
			StaticCastSharedRef<SGraphNode>(Child)->GetPins(Pins);
			const FCrumb Self{ Ctx.Crumb, Name };
			NodeCtx.Crumb = &Self;
			NodeCtx.EntityName = Name;
			NodeCtx.Pins = &Pins;
			NodeCtx.bMuteText = true;
			WalkChildren(Child, Arranged[i].Geometry, Clip, NodeCtx, Depth);
		}
	}

	/** 标签栏可能整条收起来，所以不等走到标签，直接问标签栈有哪些、哪个在前面 */
	void FWalker::VisitStack(SWidget& Stack, const FCtx& Ctx)
	{
		const TSharedPtr<SWidget> Well = FindDescendant(Stack, [](SWidget& Child)
		{
			return IsType(Child, TEXT("SDockingTabWell"));
		}, 10);
		FChildren* const Tabs = Well.IsValid() ? Well->GetChildren() : nullptr;
		for (int32 i = 0; Tabs && i < Tabs->Num(); ++i)
		{
			const TSharedRef<SWidget> Child = Tabs->GetChildAt(i);
			if (Classify(*Child) != EKind::DockTab)
			{
				continue;
			}
			const TSharedRef<SDockTab> DockTab = StaticCastSharedRef<SDockTab>(Child);
			if (!DockTab->IsForeground())
			{
				AddBackground(Background, DockTab, Ctx);
				continue;
			}
			TabContents.Add(&DockTab->GetContent().Get(), CleanText(DockTab->GetTabLabel().ToString()));

			// 收进侧边栏的标签页不在任何标签栏里，得问这个大标签的管理器
			const TSharedPtr<FTabManager> Manager = FGlobalTabmanager::Get()->GetTabManagerForMajorTab(DockTab);
			TArray<FName> Ids;
			if (Manager.IsValid())
			{
				FManagerPeek::TabIds(*Manager, Ids);
			}
			for (const FName& Id : Ids)
			{
				const TSharedPtr<SDockTab> Live = Manager->FindExistingLiveTab(FTabId(Id));
				if (Live.IsValid() && !Live->GetParentWidget().IsValid())
				{
					TabContents.Add(&Live->GetContent().Get(), CleanText(Live->GetTabLabel().ToString()));
					AddBackground(Sidebar, Live.ToSharedRef(), Ctx);
				}
			}
		}
	}

	void FWalker::AddBackground(TArray<FBackgroundTab>& To, const TSharedRef<SDockTab>& Tab, const FCtx& Ctx)
	{
		FBackgroundTab& Item = To.AddDefaulted_GetRef();
		Item.Tab = Tab;
		Item.Window = CurrentWindow;
		Item.Scope = Ctx.Scope;
		Item.Chain = CurrentChain;
		Item.Chain.Add(Tab);
	}

	/** 「放置Actor」面板左边选中的分类。格子和分类在界面上不是上下级，要自己接上；正搜索时格子来自所有分类，回空 */
	FString PlaceGroupOf(SWidget& Panel)
	{
		const TSharedPtr<SWidget> Search = FindDescendant(Panel, [](SWidget& Child) { return IsType(Child, TEXT("SEditableText")); }, 24);
		if (Search.IsValid() && !static_cast<SEditableText&>(*Search).GetText().IsEmpty())
		{
			return FString();
		}
		const TSharedPtr<SWidget> Checked = FindDescendant(Panel, [](SWidget& Child)
		{
			return IsType(Child, TEXT("SCheckBox")) && Child.GetVisibility().IsVisible() && static_cast<SCheckBox&>(Child).IsChecked();
		}, 40);
		return Checked.IsValid() ? ControlName(*Checked, EKind::CheckBox) : FString();
	}

	void FWalker::Walk(const TSharedRef<SWidget>& Widget, const FGeometry& Geometry, FSlateRect Clip, FCtx Ctx, int32 Depth)
	{
		if (Depth > 256)
		{
			return;
		}
		const EKind Kind = Classify(*Widget);
		const FSlateRect Rect = Geometry.GetRenderBoundingRect();
		if (!bDetached && Clips(*Widget, Kind))
		{
			Clip = Intersect(Clip, Rect);
		}
		// 完全在外面的整枝不看；滚动框里的例外，那些可以滚出来
		if (!bDetached && !Ctx.ScrollBox.IsValid() && AreaOf(Clip) <= 0.0)
		{
			return;
		}

		if (IsType(*Widget, TEXT("SPlacementModeTools")))
		{
			Ctx.PlaceGroup = PlaceGroupOf(*Widget);
		}

		FCrumb Tab;
		if (const FString* Label = TabContents.Find(&Widget.Get()))
		{
			Shown.Add(&Widget.Get());
			Tab.Text = *Label;
			Ctx.Crumb = &Tab;
			Ctx.Scope += TEXT(" > ") + *Label;
			AddHit(Widget, TEXT("panel"), *Label, Rect, Clip, FCtx());
		}
		else if (!Ctx.Crumb && IsType(*Widget, TEXT("SContentBrowser")))
		{
			// 从底部拉出来的内容浏览器不在标签页里，没有标签可借
			Tab.Text = NSLOCTEXT("ContentBrowser", "ContentBrowser", "Content Browser").ToString();
			Ctx.Crumb = &Tab;
			Ctx.Scope += TEXT(" > ") + Tab.Text;
		}

		if (Ctx.Pins && Ctx.Pins->Contains(Widget))
		{
			if (UEdGraphPin* const Pin = StaticCastSharedRef<SGraphPin>(Widget)->GetPinObj())
			{
				const FString Name = PinName(*Pin);
				FHit& Hit = AddHit(Widget, TEXT("pin"), Name, Rect, Clip, Ctx);
				Hit.Pin = Pin;
				Hit.Aliases.Add(Pin->PinName.ToString());
				Ctx.EntityName = Name;
			}
		}

		switch (Kind)
		{
		case EKind::DockStack:
			VisitStack(*Widget, Ctx);
			break;
		case EKind::GraphPanel:
			VisitGraph(Widget, Geometry, Clip, Ctx, Depth);
			return;
		case EKind::ListPanel:
			VisitList(Widget, Geometry, Clip, Ctx, Depth);
			return;
		case EKind::ScrollBox:
			Ctx.ScrollBox = StaticCastSharedRef<SScrollBox>(Widget);
			break;
		case EKind::DockTab:
		{
			const TSharedRef<SDockTab> DockTab = StaticCastSharedRef<SDockTab>(Widget);
			const FString Label = CleanText(DockTab->GetTabLabel().ToString());
			AddHit(Widget, TEXT("tab"), Label, Rect, Clip, Ctx);
			Ctx.EntityName = Label;
			Ctx.bMuteText = true;
			break;
		}
		case EKind::Text:
			if (!Ctx.bMuteText)
			{
				const FString Text = TextOf(*Widget);
				if (!Text.IsEmpty())
				{
					AddHit(Widget, TEXT("text"), Text, Rect, Clip, Ctx);
				}
			}
			return;
		case EKind::PlaceItem:
		{
			const FString Name = FirstText(*Widget, ETexts::Visible);
			const FCrumb Group{ Ctx.Crumb, Ctx.PlaceGroup };
			Ctx.Crumb = &Group;
			if (!Name.IsEmpty())
			{
				AddHit(Widget, TEXT("row"), Name, Rect, Clip, Ctx);
			}
			return;
		}
		case EKind::Viewport:
		{
			const FString Name = Ctx.Crumb && !Ctx.Crumb->Text.IsEmpty() ? Ctx.Crumb->Text : FString(TEXT("Viewport"));
			// 属性行、内容浏览器格子里的缩略图也是个小视口，那算行的一部分
			if (!Ctx.bInProperty && !Ctx.Table.IsValid())
			{
				AddHit(Widget, TEXT("viewport"), Name, Rect, Clip, FCtx());
			}
			break;
		}
		case EKind::CheckBox:
		case EKind::Menu:
		case EKind::Combo:
		case EKind::Button:
		case EKind::Input:
		case EKind::Column:
		{
			if (Kind == EKind::Input && Ctx.Axis)
			{
				static const TCHAR* const Names[] = { TEXT("X"), TEXT("Y"), TEXT("Z"), TEXT("W") };
				const int32 Index = FMath::Min((*Ctx.Axis)++, 3);
				FHit& Hit = AddHit(Widget, TEXT("input"), Names[Index], Rect, Clip, Ctx);
				Hit.Aliases.Add(Ctx.EntityName + Names[Index]);
				Ctx.Axis = nullptr;
				Ctx.bMuteText = true;
				break;
			}
			TArray<FString> Aliases;
			const FString Name = ControlName(*Widget, Kind, &Aliases);
			if (!Name.IsEmpty() && Name != Ctx.EntityName)
			{
				FHit& Hit = AddHit(Widget, RoleOf(Kind), Name, Rect, Clip, Ctx);
				Hit.Aliases = MoveTemp(Aliases);
				Ctx.EntityName = Name;
			}
			// 输入框里的字是内容，不是另一个控件
			Ctx.bMuteText = true;
			break;
		}
		default:
			break;
		}
		if (const TSharedPtr<SWindow> Popup = bDetached ? nullptr : FAnchorPeek::Popup(*Widget))
		{
			// 属性行里的下拉框叫什么不重要（多半就是当前值），算在这个属性名下
			const bool bNamed = !Ctx.bInProperty && !(Ctx.Crumb && Ctx.Crumb->Text == Ctx.EntityName);
			Popups.Add(Popup.Get(), JoinCrumbs(Ctx.Crumb, bNamed ? Ctx.EntityName : FString()));
		}
		WalkChildren(Widget, Geometry, Clip, Ctx, Depth);
	}

	// ────────────────────────────────────────────────────────────────────────
	// 当前值
	// ────────────────────────────────────────────────────────────────────────

	void CollectValues(SWidget& Root, TArray<FString>& Out, int32 Depth = 24)
	{
		if (Depth <= 0 || Out.Num() >= 8 || !Root.GetVisibility().IsVisible())
		{
			return;
		}
		const EKind Kind = Classify(Root);
		if (Kind == EKind::CheckBox)
		{
			const ECheckBoxState State = static_cast<SCheckBox&>(Root).GetCheckedState();
			const FString Label = FirstText(Root, ETexts::Visible);
			if (Label.IsEmpty())
			{
				Out.Add(State == ECheckBoxState::Checked ? TEXT("true") : State == ECheckBoxState::Unchecked ? TEXT("false") : TEXT("mixed"));
			}
			else if (State == ECheckBoxState::Checked)
			{
				// 一排带字的单选（移动性：静态 / 固定 / 可移动），只报选中的
				Out.Add(Label);
			}
			return;
		}
		if (IsType(Root, TEXT("SEditableText")))
		{
			SEditableText& Edit = static_cast<SEditableText&>(Root);
			const FString Text = CleanText(Edit.GetText().ToString());
			if (!Text.IsEmpty())
			{
				Out.Add(Edit.IsTextPassword() ? FString(TEXT("******")) : Text);
			}
			return;
		}
		if (Kind == EKind::Text)
		{
			const FString Text = TextOf(Root);
			if (!Text.IsEmpty())
			{
				Out.Add(Text);
			}
			return;
		}
		if (Kind == EKind::Combo)
		{
			// 下拉框外面看着是个按钮，上面的字就是当前值
			const FString Text = FirstText(Root, ETexts::Visible);
			if (!Text.IsEmpty())
			{
				Out.Add(Text);
			}
			return;
		}
		if (Kind == EKind::Button)
		{
			return;
		}
		FChildren* Children = ChildrenOf(Root);
		for (int32 i = 0; Children && i < Children->Num(); ++i)
		{
			CollectValues(*Children->GetChildAt(i), Out, Depth - 1);
		}
	}

	FString ValueOf(const FHit& Hit)
	{
		SWidget& Widget = *Hit.Widget;
		TArray<FString> Values;
		if (Hit.Role == TEXT("property"))
		{
			const TSharedPtr<SWidget> Splitter = SplitterOf(Widget);
			if (Splitter.IsValid())
			{
				CollectValues(*Splitter->GetChildren()->GetChildAt(1), Values);
			}
		}
		else if (Hit.Role == TEXT("checkbox"))
		{
			return static_cast<SCheckBox&>(Widget).IsChecked() ? TEXT("true") : TEXT("false");
		}
		else if (Hit.Role == TEXT("input"))
		{
			CollectValues(Widget, Values);
		}
		else if (Hit.Role == TEXT("category"))
		{
			// 已经不在列表里的行，问它展开没有会触发引擎断言
			ITableRow* const Row = Widget.GetParentWidget().IsValid() ? RowOf(Widget) : nullptr;
			return Row && Row->DoesItemHaveChildren() ? (Row->IsItemExpanded() ? TEXT("expanded") : TEXT("collapsed")) : TEXT("");
		}
		else if (Hit.Role == TEXT("tab"))
		{
			return static_cast<SDockTab&>(Widget).IsForeground() ? TEXT("active") : TEXT("background");
		}
		else if (Hit.Role == TEXT("pin") && Hit.Pin && Hit.Pin->LinkedTo.Num() == 0)
		{
			return Hit.Pin->GetDefaultAsString().Left(200);
		}
		return FString::Join(Values, TEXT(", ")).Left(200);
	}

	// ────────────────────────────────────────────────────────────────────────
	// 编号
	// ────────────────────────────────────────────────────────────────────────

	struct FRecord
	{
		TWeakPtr<SWidget> Widget;
		FString Name;
		FString Role;
		FString Path;
	};

	TMap<FString, FRecord>& Records()
	{
		static TMap<FString, FRecord> Map;
		return Map;
	}

	FString Remember(const FHit& Hit)
	{
		static TMap<const SWidget*, FString> ByWidget;
		static int32 Counter = 0;
		TMap<FString, FRecord>& Map = Records();

		if (const FString* Known = ByWidget.Find(Hit.Widget.Get()))
		{
			FRecord* const Record = Map.Find(*Known);
			// 地址可能被新控件重用，得确认还是同一个
			if (Record && Record->Widget.Pin() == Hit.Widget && Record->Name == Hit.Name && Record->Role == Hit.Role)
			{
				Record->Path = Hit.Path;
				return *Known;
			}
		}
		if (Map.Num() >= 2000)
		{
			// 只留最近一半，久远的编号没人再问
			TArray<FString> Keys;
			Map.GetKeys(Keys);
			for (int32 i = 0; i < Keys.Num() / 2; ++i)
			{
				Map.Remove(Keys[i]);
			}
			Map.CompactStable();
			ByWidget.Reset();
		}
		const FString Id = FString::Printf(TEXT("u%d"), ++Counter);
		Map.Add(Id, FRecord{ Hit.Widget, Hit.Name, Hit.Role, Hit.Path });
		ByWidget.Add(Hit.Widget.Get(), Id);
		return Id;
	}

	TSharedPtr<FJsonObject> ToJson(const FHit& Hit, const FString& Id)
	{
		const TSharedPtr<FJsonObject> Json = MakeShared<FJsonObject>();
		Json->SetStringField(TEXT("id"), Id);
		Json->SetStringField(TEXT("name"), Hit.Name);
		Json->SetStringField(TEXT("role"), Hit.Role);
		const FString Value = ValueOf(Hit);
		if (!Value.IsEmpty())
		{
			Json->SetStringField(TEXT("value"), Value);
		}
		Json->SetStringField(TEXT("path"), Hit.Path);
		const TSharedPtr<FJsonObject> Rect = MakeShared<FJsonObject>();
		const int32 X = FMath::FloorToInt(Hit.Clipped.Left);
		const int32 Y = FMath::FloorToInt(Hit.Clipped.Top);
		Rect->SetNumberField(TEXT("x"), X);
		Rect->SetNumberField(TEXT("y"), Y);
		Rect->SetNumberField(TEXT("width"), FMath::CeilToInt(Hit.Clipped.Right) - X);
		Rect->SetNumberField(TEXT("height"), FMath::CeilToInt(Hit.Clipped.Bottom) - Y);
		Json->SetObjectField(TEXT("rect"), Rect);
		Json->SetNumberField(TEXT("windowId"), double(NativeId(Hit.Window)));
		if (Hit.Window.IsValid())
		{
			Json->SetStringField(TEXT("window"), Hit.Window->GetTitle().ToString());
		}
		if (!Hit.Widget->IsEnabled())
		{
			Json->SetBoolField(TEXT("enabled"), false);
		}
		if (Hit.Pin)
		{
			Json->SetStringField(TEXT("direction"), Hit.Pin->Direction == EGPD_Input ? TEXT("input") : TEXT("output"));
		}
		return Json;
	}

	/**
	 * 直接指给某个控件的路径，不管那儿上面压着什么。
	 * 引擎现成的那条不带鼠标位置，拿去派发拖拽会数组越界崩溃，所以照命中测试的样子重新包一遍。
	 */
	FWidgetPath PathOf(const TSharedRef<SWidget>& Widget)
	{
		FWidgetPath Bare;
		if (!FSlateApplication::Get().GeneratePathToWidgetUnchecked(Widget, Bare))
		{
			return FWidgetPath();
		}
		TArray<FWidgetAndPointer> Items;
		for (int32 i = 0; i < Bare.Widgets.Num(); ++i)
		{
			Items.Add(FWidgetAndPointer(Bare.Widgets[i]));
		}
		return FWidgetPath(Items);
	}

	/** 这个窗口的这个点上，从窗口到最里层是哪些控件 */
	FWidgetPath LocateIn(const TSharedRef<SWindow>& Window, const FVector2D& Point)
	{
		if (!Window->IsVisible() || Window->IsWindowMinimized() || !Window->AcceptsInput() || !Window->IsScreenspaceMouseWithin(Point))
		{
			return FWidgetPath();
		}
		TArray<FWidgetAndPointer> Found = Window->GetHittestGrid().GetBubblePath(Point, 0.0f, true);
		return FWidgetPath(Found);
	}

	/**
	 * 不用引擎的 LocateWindowUnderMouse：它先问系统「真实鼠标在哪个窗口」，再拿我们给的点去那个窗口里找。
	 * 用户鼠标停在主窗口上时，弹出菜单里的点会算到主窗口头上（5.0 到 5.9 都这样）。
	 */
	FWidgetPath LocateAt(const TArray<TSharedRef<SWindow>>& Windows, const FVector2D& Point, bool bSkipToasts)
	{
		for (int32 i = Windows.Num() - 1; i >= 0; --i)
		{
			// 右下角的通知过几秒就走，不算挡着
			if (!Windows[i]->IsVisible() || Windows[i]->IsWindowMinimized() || (bSkipToasts && Windows[i]->GetType() == EWindowType::Notification))
			{
				continue;
			}
			FWidgetPath Path = LocateAt(Windows[i]->GetChildWindows(), Point, bSkipToasts);
			if (!Path.IsValid())
			{
				Path = LocateIn(Windows[i], Point);
			}
			if (Path.IsValid())
			{
				return Path;
			}
		}
		return FWidgetPath();
	}

	FWidgetPath LocateAt(const FVector2D& Point, bool bSkipToasts = false)
	{
		return LocateAt(FSlateApplication::Get().GetInteractiveTopLevelWindows(), Point, bSkipToasts);
	}

	enum class ECover : uint8
	{
		Clear,
		/**
		 * 那个点上测到的是它的上级。纯文字不接鼠标，本来就这样；
		 * 侧边栏刚拉开、还在滑动时也这样：位置已经排好，画面还没到
		 */
		Beneath,
		/** 同一个窗口里被挡着，例如压在固定的分类标题下面，滚一下就出来 */
		SameWindow,
		/** 别的编辑器窗口在它上面，滚也没用 */
		OtherWindow
	};

	/** 这个点（默认中心）上最上面的是不是它，或它里外的控件 */
	ECover CoverOf(const FHit& Hit, double Across = 0.5, double Down = 0.5)
	{
		const FVector2D Centre(FMath::Lerp(double(Hit.Clipped.Left), double(Hit.Clipped.Right), Across), FMath::Lerp(double(Hit.Clipped.Top), double(Hit.Clipped.Bottom), Down));
		const FWidgetPath Path = LocateAt(Centre, true);
		if (!Path.IsValid() || Path.Widgets.Num() == 0)
		{
			// 那个点上什么都没测到，说不出它被谁盖住
			return ECover::Clear;
		}
		for (int32 i = 0; i < Path.Widgets.Num(); ++i)
		{
			if (Path.Widgets[i].Widget == Hit.Widget)
			{
				return ECover::Clear;
			}
		}
		// 不接鼠标的控件（纯文字）测到的会是它的上级
		const TSharedRef<SWidget> Top = Path.Widgets.Last().Widget;
		for (TSharedPtr<SWidget> Parent = Hit.Widget->GetParentWidget(); Parent.IsValid(); Parent = Parent->GetParentWidget())
		{
			if (Parent == Top)
			{
				return ECover::Beneath;
			}
			// 压着它的是同一个小控件里的装饰（格子上那层透明边框、悬停高亮），不算挡住。
			// 往上走到列表、滚动区、面板还没碰头的，才是另一样东西压在上面
			const EKind Kind = Classify(*Parent);
			if (Kind == EKind::ListPanel || Kind == EKind::ScrollBox || Kind == EKind::GraphPanel || Kind == EKind::DockStack || Parent == Hit.Window)
			{
				break;
			}
			if (Path.ContainsWidget(&Parent.ToSharedRef().Get()))
			{
				return ECover::Beneath;
			}
		}
		return Top == Hit.Window || Path.Widgets[0].Widget == Hit.Window ? ECover::SameWindow : ECover::OtherWindow;
	}

	/** 视口、面板这种大块头，中间被抽屉压住了，别处还露着。给出一处露着的，按比例算 */
	bool ClearSpot(const FHit& Hit, FVector2D& Out)
	{
		if (Hit.Clipped.Right - Hit.Clipped.Left < 120 || Hit.Clipped.Bottom - Hit.Clipped.Top < 120)
		{
			return false;
		}
		// 从中间往外找
		for (const double Down : { 0.35, 0.65, 0.2, 0.8 })
		{
			for (const double Across : { 0.5, 0.3, 0.7 })
			{
				if (CoverOf(Hit, Across, Down) == ECover::Clear)
				{
					Out = FVector2D(Across, Down);
					return true;
				}
			}
		}
		return false;
	}

	// ────────────────────────────────────────────────────────────────────────
	// 匹配
	// ────────────────────────────────────────────────────────────────────────

	/** 没找到时，界面上长得最像的几个名字。用户或模型常把「重载」说成「重写」 */
	struct FNearest
	{
		static constexpr int32 KEEP = 5;
		TArray<TPair<double, FString>> Items;

		/** 相邻两个字一组，看两边有多少组相同 */
		static double Likeness(const FString& A, const FString& B)
		{
			if (A.Len() < 2 || B.Len() < 2 || B.Len() > 40)
			{
				return 0.0;
			}
			int32 Same = 0;
			for (int32 i = 0; i + 1 < A.Len(); ++i)
			{
				for (int32 k = 0; k + 1 < B.Len(); ++k)
				{
					if (A[i] == B[k] && A[i + 1] == B[k + 1])
					{
						++Same;
						break;
					}
				}
			}
			return 2.0 * Same / (A.Len() + B.Len() - 2);
		}

		void Add(double Value, const FString& Path)
		{
			if (Value <= 0.0 || (Items.Num() >= KEEP && Value <= Items.Last().Key)
				|| Items.ContainsByPredicate([&Path](const TPair<double, FString>& Item) { return Item.Value == Path; }))
			{
				return;
			}
			int32 At = 0;
			while (At < Items.Num() && Items[At].Key >= Value)
			{
				++At;
			}
			Items.Insert(TPair<double, FString>(Value, Path), At);
			if (Items.Num() > KEEP)
			{
				Items.Pop();
			}
		}
	};

	struct FQuery
	{
		TSharedPtr<FNearest> Nearest;
		FString Name;
		FString Role;
		/** 按 > 拆开，都归一化过 */
		TArray<FString> Within;
		int64 Window = 0;
	};

	bool RoleMatches(const FString& Wanted, const FString& Role)
	{
		if (Wanted.IsEmpty() || Wanted == Role)
		{
			return true;
		}
		static const TMap<FString, TArray<FString>> Accepts = {
			{ TEXT("property"), { TEXT("checkbox"), TEXT("combo"), TEXT("dropdown"), TEXT("input"), TEXT("slider"), TEXT("field"), TEXT("setting"), TEXT("toggle"), TEXT("text"), TEXT("row") } },
			{ TEXT("category"), { TEXT("group"), TEXT("section"), TEXT("header"), TEXT("row") } },
			{ TEXT("row"), { TEXT("item"), TEXT("asset"), TEXT("actor"), TEXT("folder"), TEXT("list"), TEXT("tree"), TEXT("tile"), TEXT("thumbnail"), TEXT("icon") } },
			{ TEXT("button"), { TEXT("menu"), TEXT("icon"), TEXT("link"), TEXT("toolbar") } },
			{ TEXT("combo"), { TEXT("button"), TEXT("menu"), TEXT("dropdown") } },
			{ TEXT("menu"), { TEXT("button"), TEXT("item"), TEXT("menuitem") } },
			{ TEXT("checkbox"), { TEXT("button"), TEXT("toggle"), TEXT("radio") } },
			{ TEXT("input"), { TEXT("text"), TEXT("field"), TEXT("search"), TEXT("slider") } },
			{ TEXT("tab"), { TEXT("panel"), TEXT("window") } },
			{ TEXT("text"), { TEXT("label") } }
		};
		const TArray<FString>* const Also = Accepts.Find(Role);
		return Also && Also->Contains(Wanted);
	}

	bool WithinMatches(const TArray<FString>& Within, const FString& Scope, const FString& Path)
	{
		if (Within.Num() == 0)
		{
			return true;
		}
		const FString Haystack = Normalize(Scope + TEXT(" > ") + Path);
		int32 From = 0;
		for (const FString& Part : Within)
		{
			const int32 At = Haystack.Find(Part, ESearchCase::CaseSensitive, ESearchDir::FromStart, From);
			if (At == INDEX_NONE)
			{
				return false;
			}
			From = At + Part.Len();
		}
		return true;
	}

	/** 3 同名，2 别名同名，1 包含，0 不是 */
	int32 ScoreNames(const FQuery& Query, const FString& Name, const TArray<FString>& Aliases)
	{
		const FString Shown = Normalize(Name);
		if (Shown == Query.Name)
		{
			return 3;
		}
		bool bContains = Query.Name.Len() >= 2 && Shown.Contains(Query.Name, ESearchCase::CaseSensitive);
		for (const FString& Alias : Aliases)
		{
			const FString Other = Normalize(Alias);
			if (Other == Query.Name)
			{
				return 2;
			}
			// 长提示是一句话，里面碰巧有这个词不算
			bContains |= Query.Name.Len() >= 2 && Other.Len() <= 40 && Other.Contains(Query.Name, ESearchCase::CaseSensitive);
		}
		return bContains ? 1 : 0;
	}

	int32 Score(const FQuery& Query, const FHit& Hit)
	{
		if (Hit.Role == TEXT("panel") || !RoleMatches(Query.Role, Hit.Role))
		{
			return 0;
		}
		const int32 Points = ScoreNames(Query, Hit.Name, Hit.Aliases);
		if (Points == 0 && Query.Nearest.IsValid() && Hit.Role != TEXT("text"))
		{
			const double Value = FNearest::Likeness(Query.Name, Normalize(Hit.Name));
			if (Value > 0.0 && WithinMatches(Query.Within, Hit.Scope, Hit.Path.LeftChop(Hit.Name.Len())))
			{
				Query.Nearest->Add(Value, Hit.Path);
			}
		}
		// 范围只看它外面的几层：「静态网格体」分组里有个同名属性，不能让分组自己也算在分组里
		return Points > 0 && WithinMatches(Query.Within, Hit.Scope, Hit.Path.LeftChop(Hit.Name.Len())) ? Points : 0;
	}

	bool IsExact(int32 Points)
	{
		return Points >= 2;
	}

	// ────────────────────────────────────────────────────────────────────────
	// 翻列表
	// ────────────────────────────────────────────────────────────────────────

	/**
	 * 让列表当场按新的滚动位置和展开状态重新生成行，不等下一帧。
	 * 因为能当场生成，翻完整个列表再恢复原样都在同一帧里，用户看不到闪动。
	 */
	void Settle(STableViewBase& Table)
	{
		FGeometry Geometry = Table.GetTickSpaceGeometry();
		const FSlateRect Rect = Geometry.GetLayoutBoundingRect();
		if (Rect.Bottom - Rect.Top < 40 || Rect.Right - Rect.Left < 40)
		{
			// 在没显示过的标签页里，没有自己的大小
			Geometry = FWalker::FakeGeometry();
		}
		Table.EndInertialScrolling();
		SWidget& Widget = Table;
		for (int32 i = 0; i < 12; ++i)
		{
			Widget.Tick(Geometry, FSlateApplication::Get().GetCurrentTime(), 1.0f);
			if (!Table.IsPendingRefresh())
			{
				break;
			}
		}
	}

	/** 正能打字的那种，数值框没点进去时不算 */
	bool IsEditor(const SWidget& Widget)
	{
		return IsType(Widget, TEXT("SEditableText")) || IsType(Widget, TEXT("SMultiLineEditableText"));
	}

	/**
	 * 用户正在这个列表里打字，或者正按着鼠标拖东西。
	 * 这时翻列表会把他手上的控件销毁，打了一半的字就被提交成新值了。
	 */
	bool IsInUse(const STableViewBase& Table)
	{
		FSlateApplication& App = FSlateApplication::Get();
		if (App.HasAnyMouseCaptor())
		{
			return true;
		}
		TSharedPtr<SWidget> Widget = App.GetKeyboardFocusedWidget();
		if (!Widget.IsValid() || !IsEditor(*Widget))
		{
			return false;
		}
		while (Widget.IsValid() && Widget.Get() != &Table)
		{
			Widget = Widget->GetParentWidget();
		}
		return Widget.IsValid();
	}

	struct FFound
	{
		int32 Index = INDEX_NONE;
		int32 Points = 0;
		FString Path;
		FString Role;
	};

	/** 细节面板以外的树，一次最多展开这么多个折叠项 */
	constexpr int32 MAX_UNFOLD = 60;

	/**
	 * 列表滚到哪儿能看见这一行。只滚到刚好露出来，拖拽要两行都在画面里，摆到正中会把另一行挤出去。
	 * 行高不一的（细节面板）和平铺的算不准，还是摆到正中。
	 */
	float OffsetToShow(const STableViewBase& Table, int32 Index, float Before, bool bUneven)
	{
		const float Shown = float(Table.GetNumGeneratedChildren());
		if (!bUneven && Shown >= 4.0f && !Table.GetTypeAsString().Contains(TEXT("TileView")))
		{
			// 两头多留几行：大纲会把上级固定在顶上盖住头几行，最底下一行常常只露一半
			const float Spare = FMath::Min(3.0f, FMath::FloorToFloat(Shown / 3.0f));
			if (float(Index) < Before + Spare)
			{
				return FMath::Max(0.0f, float(Index) - Spare);
			}
			if (float(Index) > Before + Shown - 1.0f - Spare)
			{
				return FMath::Max(0.0f, float(Index) - Shown + 1.0f + Spare);
			}
		}
		return FMath::Max(0.0f, float(Index) - Shown * 0.5f);
	}

	class FSweeper
	{
	public:
		FSweeper(const FTableRef& InRef, const FQuery& InQuery, double InDeadline)
			: Ref(InRef), Query(InQuery), Table(InRef.Table.Pin()), Deadline(InDeadline)
		{
		}

		TArray<FFound> Found;
		bool bTimedOut = false;

		/** 从头翻到尾，把匹配的都记下来，最后恢复原样 */
		void Collect()
		{
			Run(nullptr);
		}

		/** 翻到这一条就停下，父级保持展开，把它放到列表中间 */
		bool Reveal(const FFound& Target)
		{
			return Run(&Target);
		}

	private:
		/** 第 Index 行。没有了回空；有这一行但它不是认识的行类型时，OutRow 为空 */
		SWidget* RowAt(int32 Index, ITableRow*& OutRow)
		{
			OutRow = nullptr;
			for (int32 Attempt = 0; Attempt < 2; ++Attempt)
			{
				TSharedPtr<SWidget> Pinned;
				TSharedPtr<SWidget> Items;
				PanelsOf(*Table, Pinned, Items);
				FChildren* const Children = Items.IsValid() ? Items->GetChildren() : nullptr;
				const int32 Num = Children ? Children->Num() : 0;
				for (int32 i = 0; i < Num; ++i)
				{
					// 行是挨着的，认得一行就知道其余各行是第几行
					if (ITableRow* const Known = RowOf(*Children->GetChildAt(i)))
					{
						const int32 Slot = i + Index - Known->GetIndexInList();
						if (Slot >= 0 && Slot < Num)
						{
							SWidget& Widget = *Children->GetChildAt(Slot);
							OutRow = RowOf(Widget);
							return &Widget;
						}
						break;
					}
				}
				if (Attempt == 0)
				{
					Table->SetScrollOffset(float(Index));
					Settle(*Table);
				}
			}
			return nullptr;
		}

		bool Run(const FFound* Target)
		{
			if (!Table.IsValid())
			{
				return false;
			}
			if (IsInUse(*Table))
			{
				bTimedOut = true;
				return false;
			}
			TArray<FSeenRow> Seen;
			const float Offset = Table->GetScrollOffset();
			struct FOpened
			{
				int32 Index;
				/** 缩进比它深的都在这一组里 */
				int32 Indent;
				bool bAdvanced;
			};
			TArray<FOpened> Opened;
			TArray<FString> Ancestors;
			int32 Index = 0;
			int32 Unfolded = 0;
			bool bStopped = false;

			const auto CloseLast = [&]()
			{
				const FOpened Last = Opened.Pop();
				ITableRow* Row = nullptr;
				SWidget* const Widget = RowAt(Last.Index, Row);
				if (Widget && Last.bAdvanced)
				{
					if (const TSharedPtr<SWidget> Button = FindDescendant(*Widget, [](SWidget& Child) { return IsType(Child, TEXT("SButton")); }, 12))
					{
						FButtonPeek::Click(static_cast<SButton&>(*Button));
					}
				}
				else if (Row && Row->IsItemExpanded())
				{
					Row->ToggleExpansion();
				}
				Settle(*Table);
				return Last.Index;
			};

			Settle(*Table);
			for (int32 Guard = 0; Guard < 20000; ++Guard)
			{
				if (FPlatformTime::Seconds() > Deadline)
				{
					bTimedOut = true;
					break;
				}
				ITableRow* Row = nullptr;
				SWidget* const Widget = RowAt(Index, Row);
				if (!Widget)
				{
					break;
				}
				if (!Row)
				{
					++Index;
					continue;
				}
				const int32 Indent = FMath::Clamp(Row->GetIndentLevel(), 0, 60);
				if (Opened.Num() > 0 && Indent <= Opened.Last().Indent)
				{
					// 走出了刚才展开的那一组：里面没有要停的，合上，当前行往前挪
					Index = CloseLast() + 1;
					continue;
				}

				Ancestors.SetNum(FMath::Min(Ancestors.Num(), Indent));
				while (Ancestors.Num() < Indent)
				{
					Ancestors.Add(FString());
				}
				FWalker Walker;
				Walker.WalkRow(Ref, *Widget, Index, Ancestors);
				for (const FHit& Hit : Walker.Hits)
				{
					const int32 Points = Score(Query, Hit);
					if (Points == 0)
					{
						continue;
					}
					if (Target)
					{
						if (Hit.Path == Target->Path && Hit.Role == Target->Role)
						{
							bStopped = true;
							break;
						}
					}
					else if (Found.Num() < 64)
					{
						FFound& Item = Found.AddDefaulted_GetRef();
						Item.Index = Index;
						Item.Points = Points;
						Item.Path = Hit.Path;
						Item.Role = Hit.Role;
					}
				}
				if (bStopped)
				{
					break;
				}

				Ancestors.Add(RowName(*Widget));
				Seen.Add(FSeenRow{ Indent, Ancestors.Last() });
				if (const TSharedPtr<SButton> Advanced = CollapsedAdvanced(*Widget))
				{
					FButtonPeek::Click(*Advanced);
					Settle(*Table);
					// 高级属性和「高级」这一行平级，走到更浅的一层才算完
					Opened.Add(FOpened{ Index, Indent - 1, true });
				}
				else if (Row->DoesItemHaveChildren() && !Row->IsItemExpanded())
				{
					if (!Ref.bDetails && ++Unfolded > MAX_UNFOLD)
					{
						// 内容浏览器的文件夹树有几千层，全展开要卡住编辑器好几秒
						bTimedOut = true;
						++Index;
						continue;
					}
					Row->ToggleExpansion();
					Settle(*Table);
					Opened.Add(FOpened{ Index, Indent, false });
				}
				++Index;
			}

			if (bStopped)
			{
				Table->SetScrollOffset(OffsetToShow(*Table, Index, Offset, Ref.bDetails));
				Settle(*Table);
				return true;
			}
			while (Opened.Num() > 0)
			{
				CloseLast();
			}
			Table->SetScrollOffset(Offset);
			Settle(*Table);
			for (auto It = SeenLists().CreateIterator(); It; ++It)
			{
				if (!It->Value.Table.IsValid())
				{
					It.RemoveCurrent();
				}
			}
			SeenLists().Add(Table.Get(), FSeenList{ Table, MoveTemp(Seen) });
			return false;
		}

		const FTableRef& Ref;
		const FQuery& Query;
		TSharedPtr<STableViewBase> Table;
		double Deadline;
	};

	// ────────────────────────────────────────────────────────────────────────
	// 按帧干活
	// ────────────────────────────────────────────────────────────────────────

	/** 一次按下或输入。它自己弹出的对话框会把这次调用卡住，所以回包要能从别处先发出去 */
	struct FAction
	{
		FString RequestId;
		TAtomic<bool> bReplied{ false };
		TAtomic<bool> bReturned{ false };

		void Reply(const TSharedPtr<FJsonObject>& Data)
		{
			if (!bReplied.Exchange(true))
			{
				Data->SetNumberField(TEXT("pid"), double(FPlatformProcess::GetCurrentProcessId()));
				UAL_CommandUtils::SendResponse(RequestId, 200, Data);
			}
		}

		/** 拖拽有两头，出错时说清是哪一头：from / to */
		FString Side;

		void Refuse(const TCHAR* Error)
		{
			const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
			Data->SetBoolField(TEXT("ok"), false);
			Data->SetStringField(TEXT("error"), Error);
			if (!Side.IsEmpty())
			{
				Data->SetStringField(TEXT("side"), Side);
			}
			Reply(Data);
		}

		void ReplyStuck(const TCHAR* Field, const FString& Title)
		{
			const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
		Data->SetBoolField(TEXT("ok"), false);
		Data->SetBoolField(TEXT("handled"), false);
		Data->SetStringField(TEXT("error"), Field);
			if (Title.IsEmpty())
			{
				Data->SetBoolField(Field, true);
			}
			else
			{
				Data->SetStringField(Field, Title);
			}
			Reply(Data);
		}
	};
	using FActionRef = TSharedRef<FAction, ESPMode::ThreadSafe>;

	/** 回 true 表示下一帧还要再来 */
	using FTask = TFunction<bool()>;
	TArray<FTask> Tasks;
	/** 正在派发、还没返回的操作。对话框里再按一次按钮时会有两层 */
	TArray<FActionRef> Dispatching;
	FDelegateHandle TickHandle;

	bool InOwnDialog()
	{
		return Dispatching.Num() > 0 && FSlateApplication::Get().GetActiveModalWindow().IsValid();
	}

	/**
	 * 挂在 Slate 自己的帧上，不用引擎的 Ticker：弹出模态对话框后引擎停了，只有 Slate 还在转，
	 * 对话框里的按钮也得能找、能按。
	 */
	void OnSlateTick(float DeltaTime)
	{
		// 进度条会在别的命令执行到一半时刷新界面，那时插进来干活会打断它
		if (GIsSlowTask)
		{
			return;
		}
		if (InOwnDialog())
		{
			const FString Title = FSlateApplication::Get().GetActiveModalWindow()->GetTitle().ToString();
			// 最外层那次一定是被它卡住的；里层的还没来得及返回，不算
			for (const FActionRef& Item : TArray<FActionRef>(Dispatching))
			{
				Item->ReplyStuck(TEXT("modal"), Title);
			}
			// 引擎停着，网络消息没人收。这个 Ticker 上只有 HTTP 和 WebSocket
			FTSBackgroundableTicker::GetCoreTicker().Tick(DeltaTime);
		}
		for (int32 Left = Tasks.Num(); Left > 0 && Tasks.Num() > 0; --Left)
		{
			// 先取出来再执行：它可能弹出对话框，在里面又转进这个函数
			FTask Task = MoveTemp(Tasks[0]);
			Tasks.RemoveAt(0);
			if (Task())
			{
				Tasks.Add(MoveTemp(Task));
			}
		}
	}

	void EachFrame(FTask Task)
	{
		if (!TickHandle.IsValid())
		{
			TickHandle = FSlateApplication::Get().OnPreTick().AddStatic(&OnSlateTick);
		}
		Tasks.Add(MoveTemp(Task));
	}

	/** 用户没动鼠标时 Slate 会停止绘制，控件的新位置就一直算不出来。挂个一次性的定时器让下一帧照常画 */
	void KeepDrawing()
	{
		static TWeakPtr<FActiveTimerHandle> Pulse;
		FUAL_UiCommands::KeepAwake();
		if (Pulse.IsValid())
		{
			return;
		}
		const TArray<TSharedRef<SWindow>> Windows = FSlateApplication::Get().GetInteractiveTopLevelWindows();
		if (Windows.Num() > 0)
		{
			Pulse = Windows[0]->RegisterActiveTimer(0.0f, FWidgetActiveTimerDelegate::CreateLambda([](double, float)
			{
				return EActiveTimerReturnType::Stop;
			}));
		}
	}

	// ────────────────────────────────────────────────────────────────────────
	// ui.find
	// ────────────────────────────────────────────────────────────────────────

	/** 一次翻找最多占住编辑器这么久 */
	constexpr double SWEEP_SECONDS = 1.0;
	/** 侧边栏滑出来要的时间，过了就不再等两头 */
	constexpr double SLIDE_SECONDS = 0.8;
	/** 动过界面后等这么久还没看见它，才算这次没露出来 */
	constexpr double ARRIVE_SECONDS = 1.0;
	/** 找这么久还没有就算没有。侧边栏往外滑的时间另算 */
	constexpr double FIND_SECONDS = 1.5;

	class FFindJob : public TSharedFromThis<FFindJob>
	{
	public:
		FString RequestId;
		FQuery Query;
		bool bReveal = false;
		int32 Limit = 8;

		void Start()
		{
			StartedAt = FPlatformTime::Seconds();
			if (Step())
			{
				const TSharedRef<FFindJob> Self = AsShared();
				EachFrame([Self]()
				{
					if (!Self->Step())
					{
						return false;
					}
					KeepDrawing();
					return true;
				});
				KeepDrawing();
			}
		}

	private:
		/** 回 true 表示下一帧还要再来 */
		bool Step()
		{
			if (!FSlateApplication::IsInitialized())
			{
				UAL_CommandUtils::SendError(RequestId, 503, TEXT("Slate is not available"));
				return false;
			}
			if (Wait > 0)
			{
				--Wait;
				return true;
			}
			if (IsSliding())
			{
				return true;
			}

			FWalker Walker;
			Walker.WalkAll(Query.Window);
			TArray<FHit> Exact;
			TArray<FHit> Partial;
			TArray<FHit> Offscreen;
			int32 Covered = 0;
			/** 位置在，但被同一个窗口里的东西（内容侧滑菜单、抽屉）压着 */
			int32 Blocked = 0;
			bool bExactCovered = false;
			const double SinceAction = FPlatformTime::Seconds() - ActedAt;
			for (const FHit& Hit : Walker.Hits)
			{
				const int32 Points = Score(Query, Hit);
				if (Points == 0)
				{
					continue;
				}
				// 滚过了还只露一截，是面板太窄，不是没滚到
				if (!Hit.bVisible && (Round == 0 || Hit.Exposure < 0.2))
				{
					Offscreen.Add(Hit);
				}
				else
				{
					ECover Cover = CoverOf(Hit);
					FVector2D Spot;
					if ((Cover == ECover::SameWindow || Cover == ECover::OtherWindow) && ClearSpot(Hit, Spot))
					{
						Cover = ECover::Clear;
					}
					// 刚动过界面：侧边栏从一边滑出来，中间到了两头不一定到，都到了才算。
					// 两头各让出一成，旧版本的行有一截压在滚动条下面
					if (Round > 0 && SinceAction < SLIDE_SECONDS
						&& (Cover == ECover::Beneath || CoverOf(Hit, 0.1) != ECover::Clear || CoverOf(Hit, 0.9) != ECover::Clear))
					{
						continue;
					}
					if (Cover == ECover::Clear || Cover == ECover::Beneath)
					{
						(IsExact(Points) ? Exact : Partial).Add(Hit);
					}
					else if (Cover == ECover::SameWindow)
					{
						++Blocked;
						Offscreen.Add(Hit);
					}
					else
					{
						++Covered;
						bExactCovered |= IsExact(Points) || Hit.Path == TargetPath;
					}
				}
			}

			const bool bLate = FPlatformTime::Seconds() - StartedAt > FIND_SECONDS;
			// 刚把它滚出来就到点了，等画面跟上再说
			if (Round > 0 && (!bLate || SinceAction < ARRIVE_SECONDS))
			{
				// 已经动过界面了：要等它停稳，两帧位置一样才算数
				TArray<FHit>& Shown = Exact.Num() > 0 ? Exact : Partial;
				if (TargetPath.Len() > 0)
				{
					Shown.StableSort([this](const FHit& A, const FHit& B)
					{
						return (A.Path == TargetPath) > (B.Path == TargetPath);
					});
				}
				const bool bArrived = Shown.Num() > 0 && (TargetPath.IsEmpty() || Shown[0].Path == TargetPath);
				if (bArrived)
				{
					const FSlateRect Now = Shown[0].Full;
					const bool bStill = FMath::Abs(Now.Left - LastRect.Left) < 1 && FMath::Abs(Now.Top - LastRect.Top) < 1
						&& FMath::Abs(Now.Right - LastRect.Right) < 1;
					LastRect = Now;
					if (!bStill)
					{
						return true;
					}
					Reply(Shown, Covered);
					return false;
				}
				// 编辑器在后台时一秒只有三帧，按时间等，不按帧数
				if (!bExactCovered && (++Missed < 3 || SinceAction < ARRIVE_SECONDS))
				{
					return true;
				}
				Unreachable.Add(TargetPath);
			}
			else if (Exact.Num() > 0)
			{
				// 找的就是这个面板，顺手把它拉开
				if (bReveal && !bLate && RoleMatches(Query.Role, TEXT("tab")) && OpenDrawer(Walker, { Query.Name }))
				{
					return true;
				}
				Reply(Exact, Covered);
				return false;
			}

			// 开着的菜单里就有：别再去翻列表，翻细节面板会重建那一行，菜单跟着就关了
			const bool bInMenu = Partial.ContainsByPredicate([](const FHit& Hit) { return Hit.Window.IsValid() && Hit.Window->GetType() == EWindowType::Menu; });
			// 找到了，只是被别的编辑器窗口盖着：再翻也没用，直接说
			if (bInMenu || !bReveal || bLate || bExactCovered || bGaveUp || Round >= 3)
			{
				const bool bNone = Exact.Num() == 0 && Partial.Num() == 0;
				Finish(Walker, Exact.Num() > 0 ? Exact : Partial, bNone ? Covered + Blocked : Covered);
				return false;
			}
			RememberDrawers(Walker);
			if (!Reach(Walker, Offscreen, Partial.Num() > 0))
			{
				// 有些面板收着的时候不更新内容（换了选中物体的细节面板就是），拉开才看得到
				if (Exact.Num() == 0 && Partial.Num() == 0 && OpenDrawer(Walker, Query.Within))
				{
					return true;
				}
				if (Exact.Num() == 0 && Partial.Num() == 0)
				{
					Finish(Walker, Partial, Covered + Blocked);
					return false;
				}
				// 刚才翻过列表，手上这些行已经被销毁重建了，再问它们展开没有会让引擎断言崩溃。重新看一遍再回
				bGaveUp = true;
				Wait = 1;
				return true;
			}
			++Round;
			ActedAt = FPlatformTime::Seconds();
			Missed = 0;
			Wait = 1;
			LastRect = FSlateRect(-1.f, -1.f, -1.f, -1.f);
			return true;
		}

		/** 动手之前侧边栏是什么样，没找到时照着恢复 */
		void RememberDrawers(const FWalker& Walker)
		{
			if (bRemembered)
			{
				return;
			}
			bRemembered = true;
			FocusBefore = FSlateApplication::Get().GetKeyboardFocusedWidget();
			if (Walker.OpenDrawers.Num() > 0)
			{
				DrawerBefore = Walker.OpenDrawers[0].Tab;
			}
		}

		/** 名字对得上的面板收在侧边栏里，就拉开它。每个只拉一次，拉开了回 true */
		bool OpenDrawer(const FWalker& Walker, const TArray<FString>& Names)
		{
			for (const FBackgroundTab& Item : Walker.Drawers)
			{
				if (!Names.Contains(Normalize(CleanText(Item.Tab->GetTabLabel().ToString()))) || Tried.Contains(Item.Tab))
				{
					continue;
				}
				RememberDrawers(Walker);
				Tried.Add(Item.Tab);
				if (Activate(Item.Chain))
				{
					Sliding = Item.Tab;
					SlideFrom = FPlatformTime::Seconds();
					Still = 0;
					Wait = 1;
					return true;
				}
			}
			return false;
		}

		/** 抽屉还在往外滑。连着三帧没动才算停，里面的内容也趁这几帧建好 */
		bool IsSliding()
		{
			const TSharedPtr<SDockTab> Tab = Sliding.Pin();
			if (!Tab.IsValid())
			{
				return false;
			}
			const FSlateRect Now = Tab->GetContent()->GetTickSpaceGeometry().GetLayoutBoundingRect();
			const bool bSame = FMath::Abs(Now.Left - LastRect.Left) < 1 && FMath::Abs(Now.Right - LastRect.Right) < 1;
			Still = bSame && Now.Right - Now.Left > 40 ? Still + 1 : 0;
			LastRect = Now;
			// 头几帧动得很慢，看着像停了
			const double Elapsed = FPlatformTime::Seconds() - SlideFrom;
			if (Elapsed < 0.25 || (Still < 3 && Elapsed < ARRIVE_SECONDS))
			{
				return true;
			}
			Sliding.Reset();
			StartedAt += Elapsed;
			LastRect = FSlateRect(-1.f, -1.f, -1.f, -1.f);
			return false;
		}

		/** 什么都没找到，就把拉开过的抽屉收回去 */
		void Finish(const FWalker& Walker, TArray<FHit>& Shown, int32 Covered)
		{
			const bool bMoved = bRemembered && Walker.OpenDrawers.ContainsByPredicate([this](const FBackgroundTab& Item)
			{
				return Item.Tab != DrawerBefore.Pin();
			});
			if (Shown.Num() == 0 && Covered == 0 && bMoved)
			{
				// 抽屉丢了键盘焦点就会自己收起来，各版本都是这样，也没有别的公开接口
				const FBackgroundTab& Open = Walker.OpenDrawers[0];
				if (const TSharedPtr<SDockTab> Before = DrawerBefore.Pin())
				{
					Activate({ Before });
				}
				else
				{
					const TSharedPtr<SWidget> Focus = FocusBefore.Pin();
					FWidgetPath Path;
					const bool bBack = Focus.IsValid() && FSlateApplication::Get().GeneratePathToWidgetUnchecked(Focus.ToSharedRef(), Path)
						&& !Path.ContainsWidget(&Open.Tab->GetContent().Get());
					FSlateApplication::Get().SetKeyboardFocus(bBack ? Focus : TSharedPtr<SWidget>(Open.Window), EFocusCause::SetDirectly);
				}
			}
			Reply(Shown, Covered);
		}

		/** 想办法把它露出来。做了什么就回 true */
		bool Reach(FWalker& Walker, const TArray<FHit>& Offscreen, bool bHasPartial)
		{
			const double Deadline = FMath::Min(FPlatformTime::Seconds() + SWEEP_SECONDS, StartedAt + FIND_SECONDS);

			struct FCandidate
			{
				int32 Points = 0;
				FString Path;
				TFunction<bool()> Go;
			};
			TArray<FCandidate> Candidates;
			const auto Add = [this, &Candidates](int32 Points, const FString& Path, TFunction<bool()> Go)
			{
				if (Unreachable.Contains(Path))
				{
					return;
				}
				Candidates.Add(FCandidate{ Points, Path, MoveTemp(Go) });
			};

			// 已经在画面结构里，只是滚出去了一点
			for (const FHit& Hit : Offscreen)
			{
				if (Hit.Table.IsValid() || Hit.ScrollBox.IsValid())
				{
					Add(Score(Query, Hit), Hit.Path, [Hit]() { return ScrollTo(Hit); });
				}
			}
			AddGraphs(Walker, Add);
			AddTables(Walker, Deadline, Add);

			// 没显示出来的标签页。翻到新的后台标签就接着往里看
			const auto HasExact = [&Candidates]()
			{
				return Candidates.ContainsByPredicate([](const FCandidate& Item) { return IsExact(Item.Points); });
			};
			TArray<FBackgroundTab> Queue = Walker.Background;
			for (int32 i = 0; i < Queue.Num() && !HasExact(); ++i)
			{
				if (FPlatformTime::Seconds() > Deadline)
				{
					bTimedOut = true;
					break;
				}
				const FBackgroundTab Item = Queue[i];
				FWalker Hidden;
				Hidden.WalkBackground(Item);
				for (const FHit& Hit : Hidden.Hits)
				{
					const int32 Points = Score(Query, Hit);
					if (Points > 0)
					{
						Add(Points, Hit.Path, [Item]() { return Activate(Item.Chain); });
					}
				}
				AddGraphs(Hidden, Add);
				AddTables(Hidden, Deadline, Add);
				Queue.Append(Hidden.Background);
			}

			const bool bExact = HasExact();
			if (!bExact && bHasPartial)
			{
				// 没有更准的，用看得见的那些
				return false;
			}
			TArray<FString> Paths;
			for (const FCandidate& Item : Candidates)
			{
				if (IsExact(Item.Points) == bExact)
				{
					Paths.AddUnique(Item.Path);
				}
			}
			for (const FCandidate& Item : Candidates)
			{
				if (IsExact(Item.Points) == bExact && Item.Go())
				{
					TargetPath = Item.Path;
					Paths.Remove(Item.Path);
					Others = MoveTemp(Paths);
					return true;
				}
			}
			return false;
		}

		template <typename AddType>
		void AddTables(const FWalker& Walker, double Deadline, const AddType& Add)
		{
			TArray<FTableRef> Tables = Walker.Tables;
			// 细节面板最常被问到，先翻
			Tables.StableSort([](const FTableRef& A, const FTableRef& B) { return A.bDetails > B.bDetails; });
			for (const FTableRef& Ref : Tables)
			{
				if (FPlatformTime::Seconds() > Deadline)
				{
					bTimedOut = true;
					return;
				}
				FSweeper Sweeper(Ref, Query, Deadline);
				Sweeper.Collect();
				bTimedOut |= Sweeper.bTimedOut;
				bool bExact = false;
				for (const FFound& Found : Sweeper.Found)
				{
					bExact |= IsExact(Found.Points);
					const FQuery Wanted = Query;
					Add(Found.Points, Found.Path, [Ref, Wanted, Found]()
					{
						if (Ref.Chain.Num() > 0 && !Activate(Ref.Chain))
						{
							return false;
						}
						return FSweeper(Ref, Wanted, FPlatformTime::Seconds() + SWEEP_SECONDS).Reveal(Found);
					});
				}
				if (bExact)
				{
					return;
				}
			}
		}

		/** 图里画面外的节点没有位置，直接从图数据里找 */
		template <typename AddType>
		void AddGraphs(const FWalker& Walker, const AddType& Add)
		{
			for (const FGraphRef& Ref : Walker.Graphs)
			{
				const TSharedPtr<SGraphPanel> Panel = Ref.Panel.Pin();
				UEdGraph* const Graph = Panel.IsValid() ? Panel->GetGraphObj() : nullptr;
				if (!Graph)
				{
					continue;
				}
				for (UEdGraphNode* Node : Graph->Nodes)
				{
					if (!Node)
					{
						continue;
					}
					const FTabChain Chain = Ref.Chain;
					const TWeakObjectPtr<UEdGraphNode> Weak(Node);
					const auto Go = [Chain, Weak]()
					{
						UEdGraphNode* const Target = Weak.Get();
						if (!Target || (Chain.Num() > 0 && !Activate(Chain)))
						{
							return false;
						}
						const TSharedPtr<SGraphEditor> Editor = SGraphEditor::FindGraphEditorForGraph(Target->GetGraph());
						if (Editor.IsValid() && !PanTo(*Editor, *Target))
						{
							Editor->JumpToNode(Target, false, false);
						}
						return Editor.IsValid();
					};

					FHit Hit;
					Hit.Scope = Ref.Scope;
					Hit.Role = TEXT("node");
					Hit.Name = NodeName(*Node);
					Hit.Path = Ref.Path.IsEmpty() ? Hit.Name : Ref.Path + TEXT(" > ") + Hit.Name;
					Hit.Aliases.Add(CleanText(Node->GetNodeTitle(ENodeTitleType::ListView).ToString()));
					if (const int32 Points = Score(Query, Hit))
					{
						Add(Points, Hit.Path, Go);
					}
					const FString NodePath = Hit.Path;
					for (const UEdGraphPin* Pin : Node->Pins)
					{
						if (!Pin || Pin->bHidden)
						{
							continue;
						}
						Hit.Role = TEXT("pin");
						Hit.Name = PinName(*Pin);
						Hit.Path = NodePath + TEXT(" > ") + Hit.Name;
						Hit.Aliases = { Pin->PinName.ToString() };
						if (const int32 Points = Score(Query, Hit))
						{
							Add(Points, Hit.Path, Go);
						}
					}
				}
			}
		}

		/** 只平移到节点刚好露出来。拖拽要两头都在画面里，跳到正中会把另一头挤出去。挪不了就回 false */
		static bool PanTo(SGraphEditor& Editor, const UEdGraphNode& Node)
		{
			constexpr double MARGIN = 90.0;
			const SGraphPanel* const Panel = Editor.GetGraphPanel();
			FVector2D View = FVector2D::ZeroVector;
			float Zoom = 0.0f;
			Editor.GetViewLocation(View, Zoom);
			if (!Panel || Zoom < 0.5f)
			{
				return false;
			}
			const FVector2D Shown = FVector2D(Panel->GetTickSpaceGeometry().GetLocalSize()) / double(Zoom);
			const TSharedPtr<SGraphNode> Widget = Panel->GetNodeWidgetFromGuid(Node.NodeGuid);
			const FVector2D Known = Widget.IsValid() ? FVector2D(Widget->GetDesiredSize()) : FVector2D::ZeroVector;
			const FVector2D Size(Known.X > 1.0 ? Known.X : 300.0, Known.Y > 1.0 ? Known.Y : 200.0);
			const FVector2D Before = View;
			for (int32 Axis = 0; Axis < 2; ++Axis)
			{
				const double From = double(Axis == 0 ? Node.NodePosX : Node.NodePosY) - MARGIN;
				const double To = From + Size[Axis] + MARGIN * 2.0;
				if (To - From > Shown[Axis])
				{
					return false;
				}
				View[Axis] = FMath::Clamp(double(View[Axis]), To - Shown[Axis], From);
			}
			if (View.Equals(Before, 1.0))
			{
				return false;
			}
			Editor.SetViewLocation(View, Zoom);
			return true;
		}

		static bool ScrollTo(const FHit& Hit)
		{
			if (const TSharedPtr<SScrollBox> Box = Hit.ScrollBox.Pin())
			{
				Box->ScrollDescendantIntoView(Hit.Widget, false, EDescendantScrollDestination::Center);
			}
			if (const TSharedPtr<STableViewBase> Table = Hit.Table.Pin())
			{
				if (Hit.ItemIndex != INDEX_NONE)
				{
					const bool bUneven = Hit.bInProperty || Hit.Role == TEXT("property") || Hit.Role == TEXT("category");
					Table->SetScrollOffset(OffsetToShow(*Table, Hit.ItemIndex, float(Table->GetScrollOffset()), bUneven));
					Settle(*Table);
				}
			}
			return true;
		}

		static bool Activate(const FTabChain& Chain)
		{
			for (const TWeakPtr<SDockTab>& Weak : Chain)
			{
				const TSharedPtr<SDockTab> Tab = Weak.Pin();
				if (!Tab.IsValid())
				{
					return false;
				}
				if (!Tab->GetParentWidget().IsValid())
				{
					// 在侧边栏里，这个调用会把它拉开
					Tab->DrawAttention();
				}
				else if (!Tab->IsForeground())
				{
					Tab->ActivateInParent(ETabActivationCause::SetDirectly);
				}
			}
			return true;
		}

		void Reply(TArray<FHit>& Shown, int32 Covered)
		{
			// 同一处既有控件又有光秃秃的文字时，只留控件
			if (Shown.ContainsByPredicate([](const FHit& Hit) { return Hit.Role != TEXT("text"); }))
			{
				Shown.RemoveAll([](const FHit& Hit) { return Hit.Role == TEXT("text"); });
			}
			Shown.StableSort([this](const FHit& A, const FHit& B)
			{
				const bool bA = A.Path == TargetPath;
				const bool bB = B.Path == TargetPath;
				return bA != bB ? bA : A.Name.Len() < B.Name.Len();
			});

			TArray<TSharedPtr<FJsonValue>> Targets;
			for (const FHit& Hit : Shown)
			{
				Others.Remove(Hit.Path);
				if (Targets.Num() < Limit)
				{
					Targets.Add(MakeShared<FJsonValueObject>(ToJson(Hit, Remember(Hit))));
				}
			}
			TArray<TSharedPtr<FJsonValue>> OtherValues;
			for (int32 i = 0; i < FMath::Min(Others.Num(), 20); ++i)
			{
				OtherValues.Add(MakeShared<FJsonValueString>(Others[i]));
			}
			const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
			Data->SetBoolField(TEXT("ok"), true);
			Data->SetNumberField(TEXT("pid"), double(FPlatformProcess::GetCurrentProcessId()));
			Data->SetArrayField(TEXT("targets"), Targets);
			Data->SetArrayField(TEXT("others"), OtherValues);
			if (Shown.Num() == 0 && Query.Nearest.IsValid())
			{
				TArray<TSharedPtr<FJsonValue>> Near;
				for (const TPair<double, FString>& Item : Query.Nearest->Items)
				{
					Near.Add(MakeShared<FJsonValueString>(Item.Value));
				}
				Data->SetArrayField(TEXT("near"), Near);
			}
			Data->SetBoolField(TEXT("revealed"), Shown.Num() > 0 && (Round > 0 || Tried.Num() > 0));
			Data->SetNumberField(TEXT("covered"), Covered);
			Data->SetBoolField(TEXT("partial"), bTimedOut);
			const int32 ElapsedMs = FMath::RoundToInt((FPlatformTime::Seconds() - StartedAt) * 1000.0);
			Data->SetNumberField(TEXT("elapsedMs"), ElapsedMs);
			UE_LOG(LogUALUi, Display, TEXT("ui.find \"%s\" role=%s within=%s: %d shown, %d covered, %d rounds, tried \"%s\", %d ms"),
				*Query.Name, *Query.Role, *FString::Join(Query.Within, TEXT(" > ")), Shown.Num(), Covered, Round, *TargetPath, ElapsedMs);
			UAL_CommandUtils::SendResponse(RequestId, 200, Data);
		}

		double StartedAt = 0.0;
		double ActedAt = 0.0;
		int32 Wait = 0;
		int32 Round = 0;
		int32 Missed = 0;
		bool bTimedOut = false;
		FString TargetPath;
		TArray<FString> Others;
		TArray<TSharedPtr<SDockTab>> Tried;
		TWeakPtr<SDockTab> Sliding;
		double SlideFrom = 0.0;
		int32 Still = 0;
		/** 滚过去了也没露出来的，不再试第二遍 */
		TSet<FString> Unreachable;
		/** 翻遍了也没有更准的，下一次看到什么就回什么 */
		bool bGaveUp = false;
		bool bRemembered = false;
		TWeakPtr<SDockTab> DrawerBefore;
		TWeakPtr<SWidget> FocusBefore;
		FSlateRect LastRect = FSlateRect(-1.f, -1.f, -1.f, -1.f);
	};

	// ────────────────────────────────────────────────────────────────────────
	// ui.edits
	// ────────────────────────────────────────────────────────────────────────

	/** 用户认得出的名字：Actor 用大纲里的标签，组件带上它属于谁 */
	FString EditedName(const UObject& Object)
	{
		if (const AActor* Actor = Cast<AActor>(&Object))
		{
			return Actor->GetActorLabel();
		}
		if (const UActorComponent* Component = Cast<UActorComponent>(&Object))
		{
			const AActor* const Owner = Component->GetOwner();
			return Owner ? Owner->GetActorLabel() + TEXT(".") + Component->GetName() : Component->GetName();
		}
		return Object.GetName();
	}

	TSharedPtr<FJsonObject> EditToJson(const FTransaction& Transaction)
	{
		TArray<UObject*> Touched;
		Transaction.GetTransactionObjects(Touched);
		TArray<TSharedPtr<FJsonValue>> Objects;
		TMap<FName, UObject*> ByPath;
		for (UObject* Object : Touched)
		{
			if (!IsValid(Object) || ByPath.Contains(FName(*Object->GetPathName())))
			{
				continue;
			}
			ByPath.Add(FName(*Object->GetPathName()), Object);
			if (Objects.Num() < 50)
			{
				const TSharedPtr<FJsonObject> Item = MakeShared<FJsonObject>();
				Item->SetStringField(TEXT("name"), EditedName(*Object));
				Item->SetStringField(TEXT("class"), Object->GetClass()->GetName());
				Objects.Add(MakeShared<FJsonValueObject>(Item));
			}
		}

		TArray<FString> Lines;
		const FTransactionDiff Diff = Transaction.GenerateDiff();
		for (const TPair<FName, TSharedPtr<FTransactionObjectEvent>>& Pair : Diff.DiffMap)
		{
			UObject* const* const Object = ByPath.Find(Pair.Key);
			if (!Pair.Value.IsValid())
			{
				continue;
			}
			for (const FName& Name : Pair.Value->GetChangedProperties())
			{
				if (Lines.Num() >= 8)
				{
					break;
				}
				FString Line = Name.ToString();
				const FProperty* const Property = Object ? (*Object)->GetClass()->FindPropertyByName(Name) : nullptr;
				if (Property)
				{
					FString Value;
					Property->ExportText_InContainer(0, Value, *Object, *Object, *Object, PPF_None);
					Line += TEXT(" = ") + Value;
				}
				Lines.AddUnique(Line.Len() > 120 ? Line.Left(119) + TEXT("…") : Line);
			}
		}
		TArray<TSharedPtr<FJsonValue>> Properties;
		for (const FString& Line : Lines)
		{
			Properties.Add(MakeShared<FJsonValueString>(Line));
		}

		const TSharedPtr<FJsonObject> Entry = MakeShared<FJsonObject>();
		Entry->SetStringField(TEXT("id"), Transaction.GetId().ToString());
		Entry->SetStringField(TEXT("title"), Transaction.GetTitle().ToString());
		Entry->SetStringField(TEXT("context"), Transaction.GetContext().Context);
		Entry->SetArrayField(TEXT("objects"), Objects);
		Entry->SetArrayField(TEXT("properties"), Properties);
		return Entry;
	}

	// ────────────────────────────────────────────────────────────────────────
	// ui.press / ui.type
	// ────────────────────────────────────────────────────────────────────────

	/** 按编号找回控件。细节面板一刷新整批控件就换新的，路径完全一样的认作同一个 */
	const FHit* Relocate(FRecord& Record, const FWalker& Walker)
	{
		const TSharedPtr<SWidget> Widget = Record.Widget.Pin();
		const FHit* Best = nullptr;
		for (const FHit& Hit : Walker.Hits)
		{
			if (Hit.Role != Record.Role || Hit.Name != Record.Name)
			{
				continue;
			}
			if (Widget.IsValid() && Hit.Widget == Widget)
			{
				Best = &Hit;
				break;
			}
			if (!Best && Hit.Path == Record.Path)
			{
				Best = &Hit;
			}
		}
		if (Best)
		{
			Record.Widget = Best->Widget;
		}
		return Best;
	}

	/** 系统自带的对话框（选文件、另存为）不归 Slate 管，只能问系统。没有就回 false */
	bool FindNativeDialog(FString& OutTitle)
	{
#if PLATFORM_WINDOWS
		struct FSearch
		{
			::DWORD Pid;
			FString Title;
			bool bFound;
		};
		FSearch Search{ ::GetCurrentProcessId(), FString(), false };
		::EnumWindows([](::HWND Window, ::LPARAM Param) -> ::BOOL
		{
			FSearch& Out = *reinterpret_cast<FSearch*>(Param);
			::DWORD Pid = 0;
			::GetWindowThreadProcessId(Window, &Pid);
			WCHAR Text[256] = {};
			if (Pid != Out.Pid || !::IsWindowVisible(Window) || ::GetClassNameW(Window, Text, 256) == 0 || FString(Text) != TEXT("#32770"))
			{
				return 1;
			}
			Text[0] = 0;
			::GetWindowTextW(Window, Text, 256);
			Out.Title = Text;
			Out.bFound = true;
			return 0;
		}, reinterpret_cast<::LPARAM>(&Search));
		OutTitle = Search.Title;
		return Search.bFound;
#else
		return false;
#endif
	}

	/** 派发期间编辑器可能整个卡住（系统对话框、打开大资产），从别的线程盯着，别让盒子干等 */
	void Watch(const FActionRef& Action)
	{
		Async(EAsyncExecution::Thread, [Action]()
		{
			for (int32 i = 0; i < 100 && !Action->bReturned.Load() && !Action->bReplied.Load(); ++i)
			{
				FPlatformProcess::Sleep(0.1f);
				FString Title;
				if (i >= 5 && FindNativeDialog(Title))
				{
					Action->ReplyStuck(TEXT("modal"), Title);
				}
			}
			if (!Action->bReturned.Load() && !Action->bReplied.Load())
			{
				Action->ReplyStuck(TEXT("busy"), FString());
			}
		});
	}

	/** 派发，中途弹出对话框也能先回话 */
	void Dispatch(const FActionRef& Action, TFunctionRef<void()> Body)
	{
		Watch(Action);
		Dispatching.Add(Action);
		Body();
		Dispatching.Remove(Action);
		Action->bReturned = true;
	}

	/** 现在开着哪些窗口、菜单和面板。按之前和之后各记一次，多出来的就是它打开的 */
	struct FSurroundings
	{
		TSet<const SWindow*> Windows;
		TSet<FString> Panels;

		static void AddWindows(const TArray<TSharedRef<SWindow>>& From, TArray<TSharedRef<SWindow>>& Out)
		{
			for (const TSharedRef<SWindow>& Window : From)
			{
				const EWindowType Type = Window->GetType();
				if (Window->IsVisible() && Type != EWindowType::ToolTip && Type != EWindowType::CursorDecorator && Type != EWindowType::Notification)
				{
					Out.Add(Window);
					AddWindows(Window->GetChildWindows(), Out);
				}
			}
		}

		void Record(const FWalker& Walker)
		{
			TArray<TSharedRef<SWindow>> All;
			AddWindows(FSlateApplication::Get().GetTopLevelWindows(), All);
			for (const TSharedRef<SWindow>& Window : All)
			{
				Windows.Add(&Window.Get());
			}
			for (const FHit& Hit : Walker.Hits)
			{
				if (Hit.Role == TEXT("panel") || Hit.Role == TEXT("tab"))
				{
					Panels.Add(Hit.Name);
				}
			}
		}

		/** 新弹出来的菜单 */
		TSharedPtr<SWindow> NewMenu() const
		{
			TArray<TSharedRef<SWindow>> All;
			AddWindows(FSlateApplication::Get().GetTopLevelWindows(), All);
			const TSharedRef<SWindow>* const Found = All.FindByPredicate([this](const TSharedRef<SWindow>& Window)
			{
				return Window->GetType() == EWindowType::Menu && !Windows.Contains(&Window.Get());
			});
			return Found ? TSharedPtr<SWindow>(*Found) : nullptr;
		}

		/** 空的就是没打开什么。菜单没有标题，用打开它的那个控件的名字 */
		FString Opened(const FWalker& Walker, const FString& Pressed) const
		{
			TArray<TSharedRef<SWindow>> All;
			AddWindows(FSlateApplication::Get().GetTopLevelWindows(), All);
			for (const TSharedRef<SWindow>& Window : All)
			{
				if (!Windows.Contains(&Window.Get()))
				{
					const FString Title = CleanText(Window->GetTitle().ToString());
					return Title.IsEmpty() ? Pressed : Title;
				}
			}
			for (const FHit& Hit : Walker.Hits)
			{
				if ((Hit.Role == TEXT("panel") || Hit.Role == TEXT("tab")) && !Panels.Contains(Hit.Name))
				{
					return Hit.Name;
				}
			}
			return FString();
		}
	};

	/** 点它的时候该点哪儿 */
	struct FAim
	{
		TSharedPtr<SWidget> Widget;
		FVector2D Point = FVector2D::ZeroVector;
		FWidgetPath Path;
	};

	bool IsVisibleControl(SWidget& Widget, EKind Kind)
	{
		return Widget.GetVisibility().IsVisible() && Classify(Widget) == Kind;
	}

	/** 属性行左键点的是值，不是名字；右键点名字，菜单在那儿 */
	TSharedPtr<SWidget> ValueWidget(SWidget& Row)
	{
		const TSharedPtr<SWidget> Splitter = SplitterOf(Row);
		if (!Splitter.IsValid())
		{
			return nullptr;
		}
		const TSharedRef<SWidget> Cell = Splitter->GetChildren()->GetChildAt(1);
		for (const EKind Kind : { EKind::CheckBox, EKind::Combo, EKind::Input, EKind::Button })
		{
			if (TSharedPtr<SWidget> Found = FindDescendant(*Cell, [Kind](SWidget& Child) { return IsVisibleControl(Child, Kind); }, 24))
			{
				return Found;
			}
		}
		return Cell;
	}

	bool AimAt(const FHit& Hit, bool bRight, bool bExpander, FAim& Out)
	{
		Out.Widget = Hit.Widget;
		FSlateRect Rect = Hit.Clipped;
		TSharedPtr<SWidget> Part;
		if (bExpander)
		{
			// 箭头本身总在，没有下级时藏的是里面的按钮。吸在列表顶上的上级行整个藏着，那种按不了
			const TSharedPtr<SWidget> Arrow = FindDescendant(*Hit.Widget, [](SWidget& Child) { return IsType(Child, TEXT("SExpanderArrow")) && Child.GetVisibility().IsVisible(); }, 24);
			Part = Arrow.IsValid() ? FindDescendant(*Arrow, [](SWidget& Child) { return IsVisibleControl(Child, EKind::Button); }, 4) : nullptr;
			if (!Part.IsValid())
			{
				return false;
			}
		}
		else if (Hit.Role == TEXT("property"))
		{
			const TSharedPtr<SWidget> Splitter = SplitterOf(*Hit.Widget);
			Part = !bRight ? ValueWidget(*Hit.Widget) : Splitter.IsValid() ? TSharedPtr<SWidget>(Splitter->GetChildren()->GetChildAt(0)) : nullptr;
		}
		if (Part.IsValid())
		{
			const FWidgetPath Path = PathOf(Part.ToSharedRef());
			if (Path.IsValid())
			{
				const FSlateRect Inner = Intersect(Path.Widgets.Last().Geometry.GetRenderBoundingRect(), Rect);
				if (AreaOf(Inner) > 0.0)
				{
					Out.Widget = Part;
					Rect = Inner;
				}
			}
		}
		// 节点中间常常是引脚或空白，点标题才稳
		const double Height = double(Rect.Bottom) - Rect.Top;
		const double Down = Hit.Role == TEXT("node") ? FMath::Min(Height * 0.5, 14.0) : Height * 0.5;
		Out.Point = FVector2D((Rect.Left + Rect.Right) * 0.5, Rect.Top + Down);
		FVector2D Spot;
		if (!Part.IsValid() && CoverOf(Hit) != ECover::Clear && ClearSpot(Hit, Spot))
		{
			Out.Point = FVector2D(FMath::Lerp(Hit.Clipped.Left, Hit.Clipped.Right, Spot.X), FMath::Lerp(Hit.Clipped.Top, Hit.Clipped.Bottom, Spot.Y));
		}

		if (Hit.Window.IsValid())
		{
			Out.Path = LocateIn(Hit.Window.ToSharedRef(), Out.Point);
		}
		bool bInside = false;
		for (int32 i = 0; Out.Path.IsValid() && i < Out.Path.Widgets.Num(); ++i)
		{
			bInside |= Out.Path.Widgets[i].Widget == Out.Widget;
		}
		if (!bInside)
		{
			// 那个点上压着别的东西，直接指定控件
			Out.Path = PathOf(Out.Widget.ToSharedRef());
		}
		return Out.Path.IsValid();
	}

	bool IsPathEnabled(const FWidgetPath& Path)
	{
		for (int32 i = 0; i < Path.Widgets.Num(); ++i)
		{
			if (!Path.Widgets[i].Widget->IsEnabled())
			{
				return false;
			}
		}
		return true;
	}

	/** 按编号找回控件，找不到或者点不了就回话，返回空 */
	const FHit* FindForAction(const FActionRef& Action, const FString& Id, const FWalker& Walker)
	{
		FRecord* const Record = Records().Find(Id);
		if (!Record)
		{
			Action->Refuse(TEXT("unknown_id"));
			return nullptr;
		}
		const FHit* const Hit = Relocate(*Record, Walker);
		if (!Hit)
		{
			Action->Refuse(Record->Widget.IsValid() ? TEXT("hidden") : TEXT("gone"));
			return nullptr;
		}
		if (AreaOf(Hit->Clipped) <= 0.0)
		{
			Action->Refuse(TEXT("hidden"));
			return nullptr;
		}
		return Hit;
	}

	/** 做完以后等界面更新，再看一遍 */
	void WhenSettled(const FActionRef& Action, TFunction<void(const FWalker&)> Look)
	{
		if (Action->bReplied.Load())
		{
			return;
		}
		const double DoneAt = FPlatformTime::Seconds();
		const TSharedRef<int32> Frames = MakeShared<int32>(0);
		KeepDrawing();
		EachFrame([Look, DoneAt, Frames]()
		{
			// 新菜单头一两帧还没有大小，数值要等细节面板刷新
			if (++*Frames < 4 || FPlatformTime::Seconds() - DoneAt < 0.12)
			{
				KeepDrawing();
				return true;
			}
			FWalker Walker;
			Walker.WalkAll();
			Look(Walker);
			return false;
		});
	}

	/** 重新读那个控件再回话。Read 往回包里加东西 */
	void ReplyWhenSettled(const FActionRef& Action, const FString& Id, bool bHandled, TFunction<void(const FWalker&, const FHit*, FJsonObject&)> Read)
	{
		WhenSettled(Action, [Action, Id, bHandled, Read](const FWalker& Walker)
		{
			FRecord* const Record = Records().Find(Id);
			const FHit* const Hit = Record ? Relocate(*Record, Walker) : nullptr;
			const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
			Data->SetBoolField(TEXT("ok"), true);
			Data->SetBoolField(TEXT("handled"), bHandled);
			if (Hit)
			{
				Data->SetObjectField(TEXT("target"), ToJson(*Hit, Id));
			}
			else if (!Id.IsEmpty())
			{
				Data->SetBoolField(TEXT("gone"), true);
			}
			Read(Walker, Hit, *Data);
			Action->Reply(Data);
		});
	}

	/** 这个点上最里层的、叫得出名字的控件 */
	const FHit* HitOn(const FWidgetPath& Path, const FWalker& Walker)
	{
		TMap<const SWidget*, const FHit*> ByWidget;
		for (const FHit& Hit : Walker.Hits)
		{
			ByWidget.Add(Hit.Widget.Get(), &Hit);
		}
		for (int32 i = Path.Widgets.Num() - 1; i >= 0; --i)
		{
			const FHit* const* const Hit = ByWidget.Find(&Path.Widgets[i].Widget.Get());
			// 属性行里除了有名字的按钮，都算这一整行
			if (Hit && (!(*Hit)->bInProperty || (*Hit)->Role == TEXT("button") || (*Hit)->Role == TEXT("property")))
			{
				return *Hit;
			}
		}
		return nullptr;
	}

	/** 动作的落点：一个编号，或者一个屏幕坐标 */
	struct FSpot
	{
		FString Id;
		bool bPoint = false;
		FVector2D Point = FVector2D::ZeroVector;

		bool Parse(const FJsonObject& From)
		{
			double X = 0.0;
			double Y = 0.0;
			if (From.TryGetStringField(TEXT("id"), Id) && !Id.IsEmpty())
			{
				return true;
			}
			bPoint = From.TryGetNumberField(TEXT("x"), X) && From.TryGetNumberField(TEXT("y"), Y);
			Point = FVector2D(X, Y);
			return bPoint;
		}
	};

	struct FPress
	{
		FSpot Spot;
		FKey Button = EKeys::LeftMouseButton;
		int32 Count = 1;
		bool bExpander = false;
		FModifierKeysState Modifiers;
	};

	/** 和真鼠标走同一套派发，只是落点由我们给，不经过系统，真鼠标不动 */
	bool SendPress(const FPress& Press, const FAim& Aim)
	{
		FSlateApplication& App = FSlateApplication::Get();
		// 事件里存的是这两个集合的地址
		static TSet<FKey> Up;
		static TSet<FKey> Down;
		Down = { Press.Button };
		const auto Event = [&Press, &Aim](const TSet<FKey>& Held, FKey Button)
		{
			return FPointerEvent(FSlateApplicationBase::CursorPointerIndex, Aim.Point, Aim.Point, Held, Button, 0.0f, Press.Modifiers);
		};

		const TSharedPtr<GenericApplication> Platform = App.GetPlatformApplication();
		const TSharedPtr<ICursor> Cursor = Platform.IsValid() ? Platform->Cursor : nullptr;
		const FVector2D CursorBefore = Cursor.IsValid() ? Cursor->GetPosition() : FVector2D::ZeroVector;

		// 按钮松开时要看鼠标是不是还在它上面，所以先「移」过去
		App.RoutePointerMoveEvent(Aim.Path, Event(Up, EKeys::Invalid), true);
		bool bHandled = false;
		for (int32 i = 0; i < Press.Count; ++i)
		{
			const FReply Reply = i == 0
				? App.RoutePointerDownEvent(Aim.Path, Event(Down, Press.Button))
				: App.RoutePointerDoubleClickEvent(Aim.Path, Event(Down, Press.Button));
			bHandled |= Reply.IsEventHandled();
			bHandled |= App.RoutePointerUpEvent(Aim.Path, Event(Up, Press.Button)).IsEventHandled();
		}

		// 视口和图表按下时会抓住鼠标，松开时把它放回「原处」，原处是我们给的假位置
		if (Cursor.IsValid() && !Cursor->GetPosition().Equals(CursorBefore, 1.0))
		{
			Cursor->SetPosition(int32(CursorBefore.X), int32(CursorBefore.Y));
		}
		return bHandled;
	}

	/** 落点上是什么、该点哪儿。不行就回话，返回 false。给坐标时那儿可能没有叫得出名字的东西，OutHit 为空 */
	bool Resolve(const FActionRef& Action, const FSpot& Spot, const FWalker& Walker, bool bRight, bool bExpander, FAim& Out, const FHit*& OutHit)
	{
		OutHit = nullptr;
		if (Spot.bPoint)
		{
			Out.Point = Spot.Point;
			Out.Path = LocateAt(Spot.Point);
			if (!Out.Path.IsValid() || Out.Path.Widgets.Num() == 0)
			{
				Action->Refuse(TEXT("outside"));
				return false;
			}
			Out.Widget = Out.Path.Widgets.Last().Widget;
			OutHit = HitOn(Out.Path, Walker);
		}
		else
		{
			OutHit = FindForAction(Action, Spot.Id, Walker);
			if (!OutHit)
			{
				return false;
			}
			if (!AimAt(*OutHit, bRight, bExpander, Out))
			{
				Action->Refuse(bExpander ? TEXT("no_expander") : TEXT("hidden"));
				return false;
			}
		}
		if (!IsPathEnabled(Out.Path) || (OutHit && !OutHit->Widget->IsEnabled()))
		{
			Action->Refuse(TEXT("disabled"));
			return false;
		}
		return true;
	}

	void DoPress(const FActionRef& Action, const FPress& Press)
	{
		const TSharedRef<FSurroundings> Before = MakeShared<FSurroundings>();
		FAim Aim;
		FString Name;
		FString Id;
		FString Path;
		{
			FWalker Walker;
			Walker.WalkAll();
			const FHit* Hit = nullptr;
			if (!Resolve(Action, Press.Spot, Walker, Press.Button == EKeys::RightMouseButton, Press.bExpander, Aim, Hit))
			{
				return;
			}
			if (Hit)
			{
				Name = Hit->Name;
				Path = Hit->Path;
				Id = Press.Spot.bPoint ? Remember(*Hit) : Press.Spot.Id;
			}
			Before->Record(Walker);
		}

		bool bHandled = false;
		Dispatch(Action, [&]() { bHandled = SendPress(Press, Aim); });
		ReplyWhenSettled(Action, Id, bHandled, [Before, Name, Path](const FWalker& Walker, const FHit*, FJsonObject& Data)
		{
			if (const TSharedPtr<SWindow> Menu = Before->NewMenu())
			{
				ContextMenus().Emplace(Menu, Path);
			}
			const FString Opened = Before->Opened(Walker, Name);
			if (!Opened.IsEmpty())
			{
				Data.SetStringField(TEXT("opened"), Opened);
			}
		});
	}

	// ────────────────────────────────────────────────────────────────────────
	// ui.drag
	// ────────────────────────────────────────────────────────────────────────

	struct FDrag
	{
		FSpot From;
		FSpot To;
		FModifierKeysState Modifiers;
	};

	/** 左键按着时的鼠标，位置由我们给 */
	struct FHand
	{
		FModifierKeysState Modifiers;
		FVector2D At = FVector2D::ZeroVector;

		/** 事件里存的是集合的地址，所以得是静态的 */
		static const TSet<FKey>& Held(bool bDown)
		{
			static const TSet<FKey> None;
			static const TSet<FKey> Left = { EKeys::LeftMouseButton };
			return bDown ? Left : None;
		}

		void Move(const FWidgetPath& Path, const FVector2D& To, bool bDown)
		{
			const FVector2D Last = At;
			At = To;
			FSlateApplication::Get().RoutePointerMoveEvent(Path,
				FPointerEvent(FSlateApplicationBase::CursorPointerIndex, To, Last, Held(bDown), EKeys::Invalid, 0.0f, Modifiers), false);
		}

		/** 视口是在被问「这儿该显示什么光标」时才认出鼠标停在哪根移动轴上的。编辑器在后台时 Slate 不一定问，替它问 */
		void AskCursor(const FWidgetPath& Path) const
		{
			for (int32 i = 0; i < Path.Widgets.Num(); ++i)
			{
				if (Classify(*Path.Widgets[i].Widget) == EKind::Viewport)
				{
					Path.Widgets[i].Widget->OnCursorQuery(Path.Widgets[i].Geometry,
						FPointerEvent(FSlateApplicationBase::CursorPointerIndex, At, At, Held(false), EKeys::Invalid, 0.0f, Modifiers));
				}
			}
		}

		bool Down(const FWidgetPath& Path) const
		{
			return FSlateApplication::Get().RoutePointerDownEvent(Path,
				FPointerEvent(FSlateApplicationBase::CursorPointerIndex, At, At, Held(true), EKeys::LeftMouseButton, 0.0f, Modifiers)).IsEventHandled();
		}

		bool Up(const FWidgetPath& Path) const
		{
			return FSlateApplication::Get().RoutePointerUpEvent(Path,
				FPointerEvent(FSlateApplicationBase::CursorPointerIndex, At, At, Held(false), EKeys::LeftMouseButton, 0.0f, Modifiers)).IsEventHandled();
		}
	};

	/** 视口和图表抓住鼠标时会挪动真鼠标，做完挪回去 */
	struct FCursorKeeper
	{
		TSharedPtr<ICursor> Cursor;
		FVector2D Before = FVector2D::ZeroVector;

		FCursorKeeper()
		{
			const TSharedPtr<GenericApplication> Platform = FSlateApplication::Get().GetPlatformApplication();
			Cursor = Platform.IsValid() ? Platform->Cursor : nullptr;
			Before = Cursor.IsValid() ? FVector2D(Cursor->GetPosition()) : FVector2D::ZeroVector;
		}

		~FCursorKeeper()
		{
			if (Cursor.IsValid() && !FVector2D(Cursor->GetPosition()).Equals(Before, 1.0))
			{
				Cursor->SetPosition(int32(Before.X), int32(Before.Y));
			}
		}
	};

	/** 跨好几帧拖的时候，别让真鼠标掺和进来 */
	class FMouseGate : public IInputProcessor
	{
	public:
		virtual void Tick(const float, FSlateApplication&, TSharedRef<ICursor>) override {}
		virtual bool HandleMouseMoveEvent(FSlateApplication&, const FPointerEvent&) override { return true; }
		virtual bool HandleMouseButtonDownEvent(FSlateApplication&, const FPointerEvent&) override { return true; }

		static TSharedRef<FMouseGate> Close()
		{
			const TSharedRef<FMouseGate> Gate = MakeShared<FMouseGate>();
			FSlateApplication::Get().RegisterInputPreProcessor(Gate);
			// Slate 每帧还会照真鼠标的位置补一个移动，那个不经过预处理
			if (IConsoleVariable* const Synthetic = SyntheticMoves())
			{
				Gate->bSynthetic = Synthetic->GetBool();
				Synthetic->Set(false, ECVF_SetByConsole);
			}
			return Gate;
		}

		static void Open(const TSharedPtr<FMouseGate>& Gate)
		{
			FSlateApplication::Get().UnregisterInputPreProcessor(Gate);
			if (IConsoleVariable* const Synthetic = SyntheticMoves())
			{
				Synthetic->Set(Gate->bSynthetic, ECVF_SetByConsole);
			}
		}

	private:
		static IConsoleVariable* SyntheticMoves()
		{
			return IConsoleManager::Get().FindConsoleVariable(TEXT("Slate.EnableSyntheticCursorMoves"));
		}
		bool bSynthetic = true;
	};

	UWorld* EditedWorld()
	{
		return GEditor ? GEditor->GetEditorWorldContext().World() : nullptr;
	}

	/** 用户撤销栈上最近一步 */
	const FTransaction* LastEdit()
	{
		const UTransactor* const Buffer = FUAL_AgentUndo::UserBuffer();
		const int32 Total = Buffer ? Buffer->GetQueueLength() - Buffer->GetUndoCount() : 0;
		return Total > 0 ? Buffer->GetTransaction(Total - 1) : nullptr;
	}

	/** 移动轴没抓准时也会留下一步空的「移动元素」，要看它前后到底有没有差别。「正在被拖」这个标记不算 */
	bool HasEffect(const FTransaction& Edit)
	{
		for (const auto& Item : Edit.GenerateDiff().DiffMap)
		{
			if (Item.Value.IsValid() && (Item.Value->HasNonPropertyChanges() || Item.Value->GetChangedProperties().ContainsByPredicate(
				[](const FName& Property) { return Property != TEXT("bIsBeingMovedByEditor"); })))
			{
				return true;
			}
		}
		return false;
	}

	/** 一次拖拽从头到尾要记的东西 */
	struct FDragRun
	{
		FHand Hand;
		FAim From;
		FAim To;
		FSurroundings Before;
		TSet<TWeakObjectPtr<AActor>> Actors;
		FGuid Edit;
		bool bToViewport = false;
		bool bFromViewport = false;
		/** 源控件认了这次拖拽 */
		bool bStarted = false;
		/** 目标收下了 */
		bool bAccepted = false;
		TSharedPtr<FMouseGate> Gate;
		int32 Frame = 0;
	};
	using FDragRef = TSharedRef<FDragRun>;

	/** 不管停在哪一步，都不能把编辑器留在拖拽状态 */
	bool DropEverything()
	{
		FSlateApplication& App = FSlateApplication::Get();
		const bool bStuck = App.IsDragDropping() || App.HasAnyMouseCaptor();
		if (App.IsDragDropping())
		{
			App.CancelDragDrop();
		}
		if (App.HasAnyMouseCaptor())
		{
			App.ReleaseAllPointerCapture();
		}
		return bStuck;
	}

	/** 刚过触发距离的那个点，朝着目标的方向 */
	FVector2D FirstStep(const FDragRun& Run)
	{
		const FVector2D Way = Run.To.Point - Run.From.Point;
		const double Trigger = double(FSlateApplication::Get().GetDragTriggerDistance()) + 3.0;
		return Run.From.Point + Way * FMath::Min(1.0, Trigger / FMath::Max(1.0, Way.Size()));
	}

	/** 拖着的东西到了目标上：按目标控件的位置重新认一次，那个点上测不到它时直接指给它 */
	FWidgetPath PathTo(const FDragRun& Run)
	{
		FWidgetPath Path = LocateAt(Run.To.Point);
		return Path.IsValid() && Path.ContainsWidget(&Run.To.Widget.ToSharedRef().Get()) ? Path : Run.To.Path;
	}

	/**
	 * 拖东西进视口时先把移动轴藏起来。
	 * 拖进视口的那一下引擎会放一个预览 Actor，但正好落在移动轴上时它放的是真的，松手再放一个，就多出来一个。
	 */
	struct FGizmoHider
	{
		TArray<TPair<FLevelEditorViewportClient*, bool>> Before;

		FGizmoHider()
		{
			for (FLevelEditorViewportClient* const Client : GEditor ? GEditor->GetLevelViewportClients() : TArray<FLevelEditorViewportClient*>())
			{
				Before.Emplace(Client, Client->EngineShowFlags.ModeWidgets != 0);
				Client->EngineShowFlags.SetModeWidgets(false);
			}
		}

		~FGizmoHider()
		{
			for (const TPair<FLevelEditorViewportClient*, bool>& Item : Before)
			{
				// 放下东西时可能弹出对话框，期间视口可能被关掉
				if (GEditor && GEditor->GetLevelViewportClients().Contains(Item.Key))
				{
					Item.Key->EngineShowFlags.SetModeWidgets(Item.Value);
				}
			}
		}
	};

	/**
	 * 一口气在一帧里做完，真鼠标的事件插不进来。
	 * 源控件的反应有两种：开始一次拖放（资产、行、引脚），或者抓住鼠标自己跟着动（数值框、节点、分隔条）。
	 */
	void DragAtOnce(FDragRun& Run)
	{
		FSlateApplication& App = FSlateApplication::Get();
		const FCursorKeeper Keeper;
		FHand& Hand = Run.Hand;
		Hand.At = Run.From.Point;
		Hand.Move(Run.From.Path, Run.From.Point, false);
		Hand.Down(Run.From.Path);
		const FVector2D First = FirstStep(Run);
		Hand.Move(LocateAt(First), First, true);
		if (App.IsDragDropping())
		{
			Run.bStarted = true;
			const FGizmoHider Hider;
			const FWidgetPath Path = PathTo(Run);
			Hand.Move(Path, Run.To.Point, true);
			Hand.Move(Path, Run.To.Point, true);
			Run.bAccepted = App.IsDragDropping() && Hand.Up(Path);
		}
		else if (App.HasAnyMouseCaptor())
		{
			Run.bStarted = true;
			constexpr int32 STEPS = 10;
			for (int32 i = 1; i <= STEPS; ++i)
			{
				const FVector2D Point = FMath::Lerp(First, Run.To.Point, double(i) / STEPS);
				Hand.Move(LocateAt(Point), Point, true);
			}
			Run.bAccepted = Hand.Up(LocateAt(Run.To.Point));
		}
		else
		{
			Hand.Up(LocateAt(First));
		}
		if (DropEverything() && !Run.bAccepted)
		{
			Run.bStarted = false;
		}
	}

	void FinishDrag(const FActionRef& Action, const FDragRef& Run)
	{
		if (!Run->bStarted)
		{
			Action->Side = TEXT("from");
			Action->Refuse(TEXT("not_draggable"));
			return;
		}
		WhenSettled(Action, [Action, Run](const FWalker& Walker)
		{
			TArray<TSharedPtr<FJsonValue>> Created;
			if (UWorld* const World = EditedWorld())
			{
				for (TActorIterator<AActor> It(World); It; ++It)
				{
					if (!Run->Actors.Contains(*It) && !It->HasAnyFlags(RF_Transient))
					{
						Created.Add(MakeShared<FJsonValueString>(It->GetActorLabel()));
					}
				}
			}
			const FTransaction* const Edit = LastEdit();
			const bool bChanged = Edit && Edit->GetId() != Run->Edit && HasEffect(*Edit);
			const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
			Data->SetBoolField(TEXT("ok"), true);
			Data->SetBoolField(TEXT("handled"), true);
			// 视口什么都收，收下了却什么也没变，就是没放成
			Data->SetBoolField(TEXT("dropped"), Run->bAccepted && (!(Run->bToViewport || Run->bFromViewport) || bChanged || Created.Num() > 0));
			if (Created.Num() > 0)
			{
				Data->SetArrayField(TEXT("created"), Created);
			}
			if (bChanged)
			{
				Data->SetStringField(TEXT("changed"), Edit->GetTitle().ToString());
			}
			const FString Opened = Run->Before.Opened(Walker, FString(TEXT("menu")));
			if (!Opened.IsEmpty())
			{
				Data->SetStringField(TEXT("opened"), Opened);
			}
			Action->Reply(Data);
		});
	}

	/** 从视口里往外拖（移动轴、框选）：视口要隔几帧才算得出鼠标停在哪根轴上，移动量也是一帧一帧攒的 */
	void DragOverFrames(const FActionRef& Action, const FDragRef& Run)
	{
		Run->Gate = FMouseGate::Close();
		KeepDrawing();
		EachFrame([Action, Run]()
		{
			constexpr int32 HOVER = 4;
			constexpr int32 STEPS = 12;
			FSlateApplication& App = FSlateApplication::Get();
			const FCursorKeeper Keeper;
			const int32 Frame = Run->Frame++;
			const FVector2D First = FirstStep(*Run);
			const auto Leave = [&Run]()
			{
				DropEverything();
				FMouseGate::Open(Run->Gate);
				Run->Gate.Reset();
			};
			if (Frame < HOVER)
			{
				Run->Hand.At = Run->From.Point;
				const FWidgetPath Path = LocateAt(Run->From.Point);
				Run->Hand.Move(Path, Run->From.Point, false);
				Run->Hand.AskCursor(Path);
			}
			else if (Frame == HOVER)
			{
				Run->Hand.Down(LocateAt(Run->From.Point));
				Run->bStarted = App.HasAnyMouseCaptor();
				if (!Run->bStarted)
				{
					Run->Hand.Up(LocateAt(Run->From.Point));
					Leave();
					FinishDrag(Action, Run);
					return false;
				}
			}
			else if (!App.HasAnyMouseCaptor())
			{
				Leave();
				Action->Refuse(TEXT("interrupted"));
				return false;
			}
			else if (Frame <= HOVER + STEPS)
			{
				const FVector2D Point = FMath::Lerp(First, Run->To.Point, double(Frame - HOVER) / STEPS);
				Run->Hand.Move(LocateAt(Point), Point, true);
			}
			else if (Frame > HOVER + STEPS + 2)
			{
				Dispatch(Action, [&Run]() { Run->bAccepted = Run->Hand.Up(LocateAt(Run->To.Point)); });
				Leave();
				FinishDrag(Action, Run);
				return false;
			}
			KeepDrawing();
			return true;
		});
	}

	void DoDrag(const FActionRef& Action, const FDrag& Drag)
	{
		FSlateApplication& App = FSlateApplication::Get();
		if (App.IsDragDropping() || App.HasAnyMouseCaptor())
		{
			// 用户自己正拖着东西
			Action->Refuse(TEXT("in_use"));
			return;
		}
		const FDragRef Run = MakeShared<FDragRun>();
		{
			FWalker Walker;
			Walker.WalkAll();
			const FHit* Hit = nullptr;
			Action->Side = TEXT("from");
			if (!Resolve(Action, Drag.From, Walker, false, false, Run->From, Hit))
			{
				return;
			}
			Run->bFromViewport = Hit && Hit->Role == TEXT("viewport");
			Action->Side = TEXT("to");
			if (!Resolve(Action, Drag.To, Walker, false, false, Run->To, Hit))
			{
				return;
			}
			Run->bToViewport = Hit && Hit->Role == TEXT("viewport");
			Action->Side.Reset();
			Run->Before.Record(Walker);
		}
		if (FVector2D::Distance(Run->From.Point, Run->To.Point) <= App.GetDragTriggerDistance())
		{
			Action->Refuse(TEXT("too_close"));
			return;
		}
		Run->Hand.Modifiers = Drag.Modifiers;
		if (UWorld* const World = EditedWorld())
		{
			for (TActorIterator<AActor> It(World); It; ++It)
			{
				Run->Actors.Add(*It);
			}
		}
		if (const FTransaction* const Edit = LastEdit())
		{
			Run->Edit = Edit->GetId();
		}
		if (Run->bFromViewport)
		{
			DragOverFrames(Action, Run);
			return;
		}
		Dispatch(Action, [&Run]() { DragAtOnce(*Run); });
		FinishDrag(Action, Run);
	}

	struct FTyping
	{
		FString Id;
		FString Text;
		bool bReplace = true;
		bool bEnter = true;
	};

	/** 数值框平时只是个滑块，得到键盘焦点才换成能打字的 */
	TSharedPtr<SWidget> FocusTarget(const FHit& Hit)
	{
		SWidget& Widget = *Hit.Widget;
		const auto Accept = [](SWidget& Child)
		{
			return Child.GetVisibility().IsVisible() && (IsEditor(Child) || Child.GetType().ToString().StartsWith(TEXT("SSpinBox")));
		};
		if (Accept(Widget))
		{
			return Hit.Widget;
		}
		const TSharedPtr<SWidget> Splitter = Hit.Role == TEXT("property") ? SplitterOf(Widget) : nullptr;
		return FindDescendant(Splitter.IsValid() ? *Splitter->GetChildren()->GetChildAt(1) : Widget, Accept, 24);
	}

	/** 把键盘焦点从这个控件上拿走。侧边栏抽屉一没焦点就收起，在抽屉里的话焦点得留在抽屉上 */
	void LeaveFocus(const TSharedRef<SWidget>& Widget)
	{
		TSharedPtr<SWidget> Drawer = Widget->GetParentWidget();
		while (Drawer.IsValid() && !IsType(*Drawer, TEXT("STabDrawer")))
		{
			Drawer = Drawer->GetParentWidget();
		}
		if (Drawer.IsValid())
		{
			FSlateApplication::Get().SetKeyboardFocus(Drawer, EFocusCause::SetDirectly);
		}
		else
		{
			FSlateApplication::Get().ClearKeyboardFocus(EFocusCause::SetDirectly);
		}
	}

	/** GetText 给的是绑定的旧值，框里实际的字只能选中了再取 */
	FString TextInBox(SEditableText& Edit)
	{
		if (Edit.IsTextPassword())
		{
			return TEXT("******");
		}
		Edit.SelectAllText();
		const FString Text = Edit.GetSelectedText().ToString().Left(200);
		Edit.ClearSelection();
		Edit.GoTo(ETextLocation::EndOfDocument);
		return Text;
	}

	bool SendText(const TSharedRef<SWidget>& Editor, const FTyping& Typing)
	{
		FSlateApplication& App = FSlateApplication::Get();
		const uint32 User = 0;
		const FModifierKeysState None;
		if (IsType(*Editor, TEXT("SMultiLineEditableText")))
		{
			SMultiLineEditableText& Edit = static_cast<SMultiLineEditableText&>(*Editor);
			if (Edit.IsTextReadOnly())
			{
				return false;
			}
			if (Typing.bReplace)
			{
				Edit.SelectAllText();
				App.ProcessKeyCharEvent(FCharacterEvent(TCHAR(8), None, User, false));
			}
			// 多行框里回车是换行，逐字送不进去
			Edit.InsertTextAtCursor(Typing.Text);
		}
		else
		{
			SEditableText& Edit = static_cast<SEditableText&>(*Editor);
			if (Edit.IsTextReadOnly())
			{
				return false;
			}
			if (Typing.bReplace)
			{
				Edit.SelectAllText();
				if (Typing.Text.IsEmpty())
				{
					App.ProcessKeyCharEvent(FCharacterEvent(TCHAR(8), None, User, false));
				}
			}
			for (const TCHAR Ch : Typing.Text)
			{
				App.ProcessKeyCharEvent(FCharacterEvent(Ch, None, User, false));
			}
		}
		return true;
	}

	/** 回车提交。回框里最后的字，控件随后没了也有得报 */
	FString SendEnter(const TSharedRef<SWidget>& Editor)
	{
		FSlateApplication& App = FSlateApplication::Get();
		// 多行框要 Ctrl+回车 才算提交
		const bool bMulti = IsType(*Editor, TEXT("SMultiLineEditableText"));
		const FModifierKeysState Held(false, false, bMulti, false, false, false, false, false, false);
		const FKeyEvent Enter(EKeys::Enter, Held, 0, false, 13, 13);
		App.ProcessKeyDownEvent(Enter);
		App.ProcessKeyUpEvent(Enter);
		const FString Committed = bMulti ? FString() : TextInBox(static_cast<SEditableText&>(*Editor));
		// 提交完别占着键盘焦点，不然后面会以为用户还在打字
		if (App.GetKeyboardFocusedWidget() == Editor)
		{
			LeaveFocus(Editor);
		}
		return Committed;
	}

	struct FTablePeek : public STableViewBase
	{
		static int32 Total(const STableViewBase& Table)
		{
			return (Table.*(&FTablePeek::GetNumItemsBeingObserved))();
		}
	};

	/**
	 * 弹出菜单里的搜索框（蓝图加节点、选资产、选类）按回车是选中列表里的那一项，
	 * 而列表是分好几帧填的，字一打完就回车会落空，或者选到填到一半时的另一项。等它不再变了再回车。
	 */
	struct FListWait
	{
		TWeakPtr<STableViewBase> Table;
		TPair<int32, int32> Last = { INDEX_NONE, INDEX_NONE };
		double ChangedAt = 0.0;
		double Deadline = 0.0;

		explicit FListWait(const TSharedRef<SWidget>& Editor)
		{
			const TSharedPtr<SWindow> Window = FSlateApplication::Get().FindWidgetWindow(Editor);
			if (Window.IsValid() && Window->GetType() == EWindowType::Menu)
			{
				const TSharedPtr<SWidget> Panel = FindDescendant(*Window, [](SWidget& Child) { return IsType(Child, TEXT("SListPanel")); }, 64);
				Table = Panel.IsValid() ? TableOf(*Panel) : nullptr;
			}
			ChangedAt = FPlatformTime::Seconds();
			Deadline = ChangedAt + 2.5;
		}

		bool Done()
		{
			const TSharedPtr<STableViewBase> List = Table.Pin();
			const double Now = FPlatformTime::Seconds();
			if (!List.IsValid() || Now > Deadline)
			{
				return true;
			}
			TPair<int32, int32> State(FTablePeek::Total(*List), INDEX_NONE);
			TSharedPtr<SWidget> Pinned;
			TSharedPtr<SWidget> Items;
			PanelsOf(*List, Pinned, Items);
			FChildren* const Children = Items.IsValid() ? Items->GetChildren() : nullptr;
			for (int32 i = 0; Children && i < Children->Num(); ++i)
			{
				ITableRow* const Row = RowOf(*Children->GetChildAt(i));
				if (Row && Row->IsItemSelected())
				{
					State.Value = Row->GetIndexInList();
				}
			}
			if (State != Last)
			{
				Last = State;
				ChangedAt = Now;
			}
			return State.Key > 0 && Now - ChangedAt > 0.3;
		}
	};

	void ReplyTyped(const FActionRef& Action, const FString& Id, const TWeakPtr<SWidget>& Editor, const FString& Committed)
	{
		ReplyWhenSettled(Action, Id, true, [Editor, Committed](const FWalker&, const FHit* Hit, FJsonObject& Data)
		{
			// 没提交时属性还是旧值，要报的是框里正打着的字
			const TSharedPtr<SWidget> Open = Editor.Pin();
			if (Open.IsValid() && IsType(*Open, TEXT("SEditableText")))
			{
				Data.SetStringField(TEXT("value"), TextInBox(static_cast<SEditableText&>(*Open)));
			}
			else
			{
				Data.SetStringField(TEXT("value"), Hit ? ValueOf(*Hit) : Committed);
			}
		});
	}

	void DoType(const FActionRef& Action, const FTyping& Typing)
	{
		FWalker Walker;
		Walker.WalkAll();
		const FHit* const Hit = FindForAction(Action, Typing.Id, Walker);
		if (!Hit)
		{
			return;
		}
		const TSharedPtr<SWidget> Target = FocusTarget(*Hit);
		if (!Target.IsValid())
		{
			Action->Refuse(TEXT("not_editable"));
			return;
		}
		const FWidgetPath Path = PathOf(Target.ToSharedRef());
		if (!Path.IsValid() || !IsPathEnabled(Path))
		{
			Action->Refuse(TEXT("disabled"));
			return;
		}
		if (!IsEditor(*Target) && FSlateApplication::Get().GetKeyboardFocusedWidget() == Target)
		{
			// 刚拖过的数值框自己占着焦点，再给一次它不会切成能打字的样子
			LeaveFocus(Target.ToSharedRef());
		}
		const TWeakPtr<SWidget> Requested = Target;
		FSlateApplication::Get().SetKeyboardFocus(Target, EFocusCause::SetDirectly);

		const double Since = FPlatformTime::Seconds();
		KeepDrawing();
		EachFrame([Action, Typing, Since, Requested]()
		{
			const TSharedPtr<SWidget> Focused = FSlateApplication::Get().GetKeyboardFocusedWidget();
			if (!Focused.IsValid() || !IsEditor(*Focused))
			{
				if (FPlatformTime::Seconds() - Since < 1.0)
				{
					KeepDrawing();
					return true;
				}
				Action->Refuse(TEXT("not_editable"));
				return false;
			}
			// 数值框会将焦点转给内部编辑框。只接受原控件或它的子控件。
			const TSharedPtr<SWidget> Original = Requested.Pin();
			const FWidgetPath FocusPath = PathOf(Focused.ToSharedRef());
			if (!Original.IsValid() || !FocusPath.IsValid() || !FocusPath.ContainsWidget(Original.Get()) || !IsPathEnabled(FocusPath))
			{
				Action->Refuse(TEXT("interrupted"));
				return false;
			}
			bool bTyped = false;
			Dispatch(Action, [&]() { bTyped = SendText(Focused.ToSharedRef(), Typing); });
			if (!bTyped)
			{
				Action->Refuse(TEXT("read_only"));
				return false;
			}
			if (!Typing.bEnter)
			{
				ReplyTyped(Action, Typing.Id, Focused, FString());
				return false;
			}
			const TSharedRef<FListWait> Wait = MakeShared<FListWait>(Focused.ToSharedRef());
			const TWeakPtr<SWidget> Weak = Focused;
			const auto Finish = [Action, Typing, Wait, Weak]()
			{
				if (!Wait->Done())
				{
					KeepDrawing();
					return true;
				}
				const TSharedPtr<SWidget> Editor = Weak.Pin();
				if (!Editor.IsValid() || FSlateApplication::Get().GetKeyboardFocusedWidget() != Editor)
				{
					// 等的时候用户点了别处，回车会落到别的地方去
					Action->Refuse(TEXT("interrupted"));
					return false;
				}
				FString Committed;
				Dispatch(Action, [&]() { Committed = SendEnter(Editor.ToSharedRef()); });
				ReplyTyped(Action, Typing.Id, nullptr, Committed);
				return false;
			};
			if (Finish())
			{
				EachFrame(Finish);
			}
			return false;
		});
	}

	/** 最后一条命令之后再撑这么久 */
	constexpr double AWAKE_SECONDS = 5.0;
	double AwakeUntil = 0.0;
	FDelegateHandle AwakeHandle;
#if ENGINE_MAJOR_VERSION == 5 && ENGINE_MINOR_VERSION == 0
	/**
	 * 5.0 没有「先别降速」的委托，只看用户的「在后台时占用较少 CPU」设置。
	 * 引擎每帧在 OnBeginFrame 和 OnSamplingInput 之间决定这帧跑多快，只在这一小段里把内存中的值压下去，
	 * 设置面板和存盘看到的始终是用户自己的值。
	 */
	FDelegateHandle AwakeEndHandle;
	bool bThrottleHeld = false;

	void HoldThrottle()
	{
		UEditorPerformanceSettings* const Settings = GetMutableDefault<UEditorPerformanceSettings>();
		if (FPlatformTime::Seconds() < AwakeUntil && Settings->bThrottleCPUWhenNotForeground)
		{
			Settings->bThrottleCPUWhenNotForeground = false;
			bThrottleHeld = true;
		}
	}

	void ReturnThrottle()
	{
		if (bThrottleHeld)
		{
			GetMutableDefault<UEditorPerformanceSettings>()->bThrottleCPUWhenNotForeground = true;
			bThrottleHeld = false;
		}
	}
#endif

	FModifierKeysState ModifiersOf(const FJsonObject& Payload)
	{
		const TArray<TSharedPtr<FJsonValue>>* Keys = nullptr;
		TSet<FString> Held;
		if (Payload.TryGetArrayField(TEXT("modifiers"), Keys))
		{
			for (const TSharedPtr<FJsonValue>& Key : *Keys)
			{
				Held.Add(Key->AsString().ToLower());
			}
		}
		return FModifierKeysState(Held.Contains(TEXT("shift")), false, Held.Contains(TEXT("ctrl")), false,
			Held.Contains(TEXT("alt")), false, false, false, false);
	}

	bool RequireSlate(const FString& RequestId)
	{
		if (FSlateApplication::IsInitialized())
		{
			return true;
		}
		UAL_CommandUtils::SendError(RequestId, 503, TEXT("Slate is not available"));
		return false;
	}
}

void FUAL_UiCommands::RegisterCommands(TMap<FString, TFunction<void(const TSharedPtr<FJsonObject>&, const FString)>>& CommandMap)
{
	CommandMap.Add(TEXT("ui.process"), [](const TSharedPtr<FJsonObject>&, const FString RequestId)
	{
		const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
		Data->SetNumberField(TEXT("pid"), double(FPlatformProcess::GetCurrentProcessId()));
		UAL_CommandUtils::SendResponse(RequestId, 200, Data);
	});
	CommandMap.Add(TEXT("ui.at"), &Handle_At);
	CommandMap.Add(TEXT("ui.find"), &Handle_Find);
	CommandMap.Add(TEXT("ui.track"), &Handle_Track);
	CommandMap.Add(TEXT("ui.edits"), &Handle_Edits);
	CommandMap.Add(TEXT("ui.press"), &Handle_Press);
	CommandMap.Add(TEXT("ui.type"), &Handle_Type);
	CommandMap.Add(TEXT("ui.drag"), &Handle_Drag);
}

void FUAL_UiCommands::KeepAwake()
{
	using namespace UALUi;
	AwakeUntil = FPlatformTime::Seconds() + AWAKE_SECONDS;
#if ENGINE_MAJOR_VERSION > 5 || ENGINE_MINOR_VERSION >= 1
	if (GEditor && !AwakeHandle.IsValid())
	{
		const UEditorEngine::FShouldDisableCPUThrottling Awake = UEditorEngine::FShouldDisableCPUThrottling::CreateLambda([]()
		{
			return FPlatformTime::Seconds() < AwakeUntil;
		});
		AwakeHandle = Awake.GetHandle();
		GEditor->ShouldDisableCPUThrottlingDelegates.Add(Awake);
	}
#else
	if (!AwakeHandle.IsValid())
	{
		AwakeHandle = FCoreDelegates::OnBeginFrame.AddStatic(&HoldThrottle);
		AwakeEndHandle = FCoreDelegates::OnSamplingInput.AddStatic(&ReturnThrottle);
	}
#endif
}

void FUAL_UiCommands::Shutdown()
{
	using namespace UALUi;
#if ENGINE_MAJOR_VERSION > 5 || ENGINE_MINOR_VERSION >= 1
	// 退出流程里 GEditor 可能已经是野指针，那时也不会再有人调这个委托
	if (AwakeHandle.IsValid() && GEditor && UObjectInitialized() && !IsEngineExitRequested())
	{
		GEditor->ShouldDisableCPUThrottlingDelegates.RemoveAll([](const UEditorEngine::FShouldDisableCPUThrottling& Item)
		{
			return Item.GetHandle() == AwakeHandle;
		});
	}
#else
	FCoreDelegates::OnBeginFrame.Remove(AwakeHandle);
	FCoreDelegates::OnSamplingInput.Remove(AwakeEndHandle);
#endif
	AwakeHandle.Reset();
	if (TickHandle.IsValid() && FSlateApplication::IsInitialized())
	{
		FSlateApplication::Get().OnPreTick().Remove(TickHandle);
	}
	TickHandle.Reset();
	Tasks.Reset();
}

bool FUAL_UiCommands::RunInDialog(TFunction<void()> Work)
{
	using namespace UALUi;
	if (!FSlateApplication::IsInitialized() || !InOwnDialog())
	{
		return false;
	}
	EachFrame([Work]()
	{
		Work();
		return false;
	});
	return true;
}

bool FUAL_UiCommands::BlockedByDialog(const FString& Method)
{
	return !Method.StartsWith(TEXT("ui.")) && FSlateApplication::IsInitialized() && UALUi::InOwnDialog();
}

void FUAL_UiCommands::Handle_Press(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	using namespace UALUi;
	FPress Press;
	if (!Payload.IsValid() || !Press.Spot.Parse(*Payload))
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("Missing id, or x and y"));
		return;
	}
	if (!RequireSlate(RequestId))
	{
		return;
	}
	FString Button;
	if (Payload->TryGetStringField(TEXT("button"), Button) && Button == TEXT("right"))
	{
		Press.Button = EKeys::RightMouseButton;
	}
	double Count = 1.0;
	Payload->TryGetNumberField(TEXT("count"), Count);
	Press.Count = Count >= 2.0 ? 2 : 1;
	FString Part;
	Press.bExpander = Payload->TryGetStringField(TEXT("part"), Part) && Part == TEXT("expander");
	Press.Modifiers = UALUi::ModifiersOf(*Payload);

	// 放到下一帧：这里还套着 agent 的撤销栈，用户点出来的改动得进用户自己的
	const FActionRef Action = MakeShared<FAction, ESPMode::ThreadSafe>();
	Action->RequestId = RequestId;
	KeepDrawing();
	EachFrame([Action, Press]()
	{
		DoPress(Action, Press);
		return false;
	});
}

void FUAL_UiCommands::Handle_Type(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	using namespace UALUi;
	FTyping Typing;
	if (!Payload.IsValid() || !Payload->TryGetStringField(TEXT("id"), Typing.Id) || !Payload->TryGetStringField(TEXT("text"), Typing.Text))
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("Missing id or text"));
		return;
	}
	if (!RequireSlate(RequestId))
	{
		return;
	}
	Payload->TryGetBoolField(TEXT("replace"), Typing.bReplace);
	FString Commit;
	Typing.bEnter = !Payload->TryGetStringField(TEXT("commit"), Commit) || Commit != TEXT("none");

	const FActionRef Action = MakeShared<FAction, ESPMode::ThreadSafe>();
	Action->RequestId = RequestId;
	KeepDrawing();
	EachFrame([Action, Typing]()
	{
		DoType(Action, Typing);
		return false;
	});
}

void FUAL_UiCommands::Handle_At(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	using namespace UALUi;
	double X = 0.0;
	double Y = 0.0;
	if (!Payload.IsValid() || !Payload->TryGetNumberField(TEXT("x"), X) || !Payload->TryGetNumberField(TEXT("y"), Y))
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("Missing x or y"));
		return;
	}
	if (!RequireSlate(RequestId))
	{
		return;
	}

	const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
	Data->SetBoolField(TEXT("ok"), true);
	Data->SetNumberField(TEXT("pid"), double(FPlatformProcess::GetCurrentProcessId()));
	const FWidgetPath Path = LocateAt(FVector2D(X, Y));
	const FHit* Best = nullptr;
	FWalker Walker;
	if (Path.IsValid())
	{
		Walker.WalkAll();
		Best = HitOn(Path, Walker);
	}
	Data->SetBoolField(TEXT("found"), Best != nullptr);
	if (Best)
	{
		Data->SetObjectField(TEXT("target"), ToJson(*Best, Remember(*Best)));
	}
	UAL_CommandUtils::SendResponse(RequestId, 200, Data);
}

void FUAL_UiCommands::Handle_Find(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	using namespace UALUi;
	FString Name;
	if (!Payload.IsValid() || !Payload->TryGetStringField(TEXT("name"), Name) || Normalize(Name).IsEmpty())
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("Missing name"));
		return;
	}
	if (!RequireSlate(RequestId))
	{
		return;
	}

	const TSharedRef<FFindJob> Job = MakeShared<FFindJob>();
	Job->RequestId = RequestId;
	Job->Query.Name = Normalize(Name);
	Job->Query.Nearest = MakeShared<FNearest>();
	Payload->TryGetStringField(TEXT("role"), Job->Query.Role);
	Job->Query.Role = Job->Query.Role.ToLower();
	FString Within;
	if (Payload->TryGetStringField(TEXT("within"), Within))
	{
		TArray<FString> Parts;
		Within.ParseIntoArray(Parts, TEXT(">"));
		for (const FString& Part : Parts)
		{
			const FString Clean = Normalize(Part);
			if (!Clean.IsEmpty())
			{
				Job->Query.Within.Add(Clean);
			}
		}
	}
	double Window = 0.0;
	if (Payload->TryGetNumberField(TEXT("windowId"), Window))
	{
		Job->Query.Window = int64(Window);
	}
	Payload->TryGetBoolField(TEXT("reveal"), Job->bReveal);
	double Limit = 8.0;
	if (Payload->TryGetNumberField(TEXT("limit"), Limit))
	{
		Job->Limit = FMath::Clamp(int32(Limit), 1, 50);
	}
	Job->Start();
}

void FUAL_UiCommands::Handle_Track(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	using namespace UALUi;
	FString Id;
	if (!Payload.IsValid() || !Payload->TryGetStringField(TEXT("id"), Id))
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("Missing id"));
		return;
	}
	if (!RequireSlate(RequestId))
	{
		return;
	}

	const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
	Data->SetBoolField(TEXT("ok"), true);
	Data->SetNumberField(TEXT("pid"), double(FPlatformProcess::GetCurrentProcessId()));
	const auto Reply = [&Data, &RequestId](bool bFound, bool bVisible, const TCHAR* Reason)
	{
		Data->SetBoolField(TEXT("found"), bFound);
		Data->SetBoolField(TEXT("visible"), bVisible);
		if (Reason)
		{
			Data->SetStringField(TEXT("reason"), Reason);
		}
		UAL_CommandUtils::SendResponse(RequestId, 200, Data);
	};

	FRecord* const Record = Records().Find(Id);
	if (!Record)
	{
		Reply(false, false, TEXT("unknown_id"));
		return;
	}

	FWalker Walker;
	Walker.WalkAll();
	const FHit* const Best = Relocate(*Record, Walker);
	if (!Best)
	{
		// 控件还活着只是不在画面里（滚走、切走了标签页），和真没了要分开说
		const bool bAlive = Record->Widget.IsValid();
		Reply(bAlive, false, bAlive ? TEXT("hidden") : TEXT("gone"));
		return;
	}
	const ECover Cover = CoverOf(*Best);
	const bool bVisible = Best->bVisible && (Cover == ECover::Clear || Cover == ECover::Beneath);
	Data->SetObjectField(TEXT("target"), ToJson(*Best, Id));
	Reply(true, bVisible, bVisible ? nullptr : TEXT("hidden"));
}

void FUAL_UiCommands::Handle_Edits(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	double Limit = 200.0;
	if (Payload.IsValid())
	{
		Payload->TryGetNumberField(TEXT("limit"), Limit);
	}
	const UTransactor* const Buffer = FUAL_AgentUndo::UserBuffer();
	if (!Buffer)
	{
		UAL_CommandUtils::SendError(RequestId, 503, TEXT("The editor undo buffer is not available"));
		return;
	}

	const int32 Total = FMath::Max(0, Buffer->GetQueueLength() - Buffer->GetUndoCount());
	const int32 Count = Limit > 0.0 ? FMath::Min(Total, int32(Limit)) : Total;
	TArray<TSharedPtr<FJsonValue>> Entries;
	for (int32 i = Total - Count; i < Total; ++i)
	{
		if (const FTransaction* const Transaction = Buffer->GetTransaction(i))
		{
			Entries.Add(MakeShared<FJsonValueObject>(UALUi::EditToJson(*Transaction)));
		}
	}
	const TSharedPtr<FJsonObject> Data = MakeShared<FJsonObject>();
	Data->SetBoolField(TEXT("ok"), true);
	Data->SetNumberField(TEXT("pid"), double(FPlatformProcess::GetCurrentProcessId()));
	Data->SetNumberField(TEXT("total"), Total);
	Data->SetArrayField(TEXT("entries"), Entries);
	UAL_CommandUtils::SendResponse(RequestId, 200, Data);
}

void FUAL_UiCommands::Handle_Drag(const TSharedPtr<FJsonObject>& Payload, const FString RequestId)
{
	using namespace UALUi;
	const TSharedPtr<FJsonObject>* From = nullptr;
	const TSharedPtr<FJsonObject>* To = nullptr;
	FDrag Drag;
	if (!Payload.IsValid() || !Payload->TryGetObjectField(TEXT("from"), From) || !Payload->TryGetObjectField(TEXT("to"), To)
		|| !Drag.From.Parse(**From) || !Drag.To.Parse(**To))
	{
		UAL_CommandUtils::SendError(RequestId, 400, TEXT("from and to each need an id, or x and y"));
		return;
	}
	if (!RequireSlate(RequestId))
	{
		return;
	}
	Drag.Modifiers = ModifiersOf(*Payload);
	const FActionRef Action = MakeShared<FAction, ESPMode::ThreadSafe>();
	Action->RequestId = RequestId;
	KeepDrawing();
	EachFrame([Action, Drag]()
	{
		DoDrag(Action, Drag);
		return false;
	});
}
